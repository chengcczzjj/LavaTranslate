// macOS 原生无光标高速截屏与单次窗口枚举动态库（通过 koffi 载入主进程的工作线程调用）。
// 1. 使用 ScreenCaptureKit SCScreenshotManager 且显式设置 showsCursor = NO，彻底消除截屏把鼠标指针留在原地的问题
//    （包括系统无障碍放大指针与摇晃放大光标，CGWindowListCreateImage 无法排除这类 WindowServer 顶层合成光标）。
// 2. macOS 26+ 优先走 captureScreenshotWithRect:configuration: 免去 SCShareableContent 枚举；
//    macOS 14/15 自动回退到 SCShareableContent + captureImageWithFilter:configuration:（同一抓屏会话内多屏共享一次枚举）。
// 3. 使用 Accelerate vImagePermuteChannels_ARGB8888 SIMD 直接在 CGDataProvider 与 Node Buffer 之间一步完成去行尾对齐与 BGRA->RGBA 转换，省去多次整屏内存拷贝。
// 4. 使用单次 CGWindowListCopyWindowInfo 在 <0.3ms 内完成全部在屏窗口矩形与层级枚举，替代 node-screenshots/xcap 在 Mac 上每个窗口重复调用 11 次 CGWindowListCopyWindowInfo 的 O(N^2) 阻塞。

#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreVideo/CoreVideo.h>
#import <Accelerate/Accelerate.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <dlfcn.h>
#include <math.h>
#include <os/lock.h>
#include <stdint.h>
#include <string.h>

// 动态协议声明：兼容在 Xcode 15/16/26+ 任意 SDK 下无警告编译，并在 macOS 26+ 运行时按需启用零枚举矩形截屏 API。
@protocol LavaSCScreenshotConfigProto <NSObject>
@property(nonatomic, assign) NSInteger width;
@property(nonatomic, assign) NSInteger height;
@property(nonatomic, assign) BOOL showsCursor;
@property(nonatomic, assign) BOOL ignoreShadows;
@property(nonatomic, assign) NSInteger displayIntent; // 1 = SCScreenshotDisplayIntentLocal
@property(nonatomic, assign) NSInteger dynamicRange;  // 0 = SCScreenshotDynamicRangeSDR
@end

@protocol LavaSCScreenshotOutputProto <NSObject>
- (nullable CGImageRef)sdrImage;
- (nullable CGImageRef)hdrImage;
@end

@protocol LavaSCScreenshotManagerRectProto <NSObject>
+ (void)captureScreenshotWithRect:(CGRect)rect
                    configuration:(id)config
                completionHandler:(void (^)(id _Nullable output, NSError * _Nullable error))completionHandler;
@end

typedef CGImageRef _Nullable (*LavaCGWindowListCreateImageFn)(
    CGRect screenBounds,
    CGWindowListOption listOption,
    CGWindowID windowID,
    CGWindowImageOption imageOption
);

static os_unfair_lock g_session_lock = OS_UNFAIR_LOCK_INIT;
static uint32_t g_cached_session_id = 0;
static id g_cached_shareable_content = nil;

static uint8_t probe_pixel_alpha(CGImageRef image, size_t x, size_t y) {
  CGImageRef sub = CGImageCreateWithImageInRect(image, CGRectMake((CGFloat)x, (CGFloat)y, 1.0, 1.0));
  if (!sub) return 255;
  uint8_t px[4] = {0, 0, 0, 255};
  CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
  CGContextRef ctx = CGBitmapContextCreate(
      px, 1, 1, 8, 4, cs,
      (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big
  );
  CGColorSpaceRelease(cs);
  if (ctx) {
    CGContextSetBlendMode(ctx, kCGBlendModeCopy);
    CGContextDrawImage(ctx, CGRectMake(0, 0, 1, 1), sub);
    CGContextRelease(ctx);
  }
  CGImageRelease(sub);
  return px[3];
}

// 检测某些多屏盒盖场景下 rect 截屏仅在左上角绘制了 1x 内容、其余区域透明的情况；
// 先探测右下象限内部点 (3w/4, 3h/4)，正常不透明桌面首点即命中非零 alpha 并立即短路返回（仅 1x1 像素读取）。
static bool is_under_painted(CGImageRef image) {
  size_t w = CGImageGetWidth(image);
  size_t h = CGImageGetHeight(image);
  if (w == 0 || h == 0) return true;
  const size_t probes[4][2] = {
    { (w * 3) / 4, (h * 3) / 4 },
    { w - 1, 0 },
    { 0, h - 1 },
    { w - 1, h - 1 }
  };
  for (int i = 0; i < 4; i++) {
    if (probe_pixel_alpha(image, probes[i][0], probes[i][1]) != 0) {
      return false;
    }
  }
  return true;
}

static int unpack_cgimage_to_rgba(
    CGImageRef image,
    uint8_t *out_rgba,
    size_t out_cap,
    int32_t *out_wh
) {
  if (!image || !out_wh) return -1;
  size_t width = CGImageGetWidth(image);
  size_t height = CGImageGetHeight(image);
  if (width == 0 || height == 0) return -1;
  out_wh[0] = (int32_t)width;
  out_wh[1] = (int32_t)height;

  size_t dst_row_bytes = width * 4;
  size_t needed = dst_row_bytes * height;
  if (!out_rgba || out_cap < needed) return -2;

  size_t bpc = CGImageGetBitsPerComponent(image);
  size_t bpp = CGImageGetBitsPerPixel(image);
  size_t src_row_bytes = CGImageGetBytesPerRow(image);
  CGBitmapInfo info = CGImageGetBitmapInfo(image);
  CGBitmapInfo byte_order = info & kCGBitmapByteOrderMask;
  CGImageAlphaInfo alpha_info = (CGImageAlphaInfo)(info & kCGBitmapAlphaInfoMask);
  bool float_components = (info & kCGBitmapFloatComponents) != 0;

  if (!float_components && bpc == 8 && bpp == 32 && src_row_bytes >= dst_row_bytes) {
    uint8_t permute[4] = {0, 1, 2, 3};
    bool can_vimage = false;
    bool force_opaque = false;

    if (byte_order == kCGBitmapByteOrder32Little) {
      if (alpha_info == kCGImageAlphaPremultipliedFirst ||
          alpha_info == kCGImageAlphaFirst ||
          alpha_info == kCGImageAlphaNoneSkipFirst) {
        // Little-endian ARGB32 -> 内存字节序 [B, G, R, A/X]
        permute[0] = 2; permute[1] = 1; permute[2] = 0; permute[3] = 3;
        can_vimage = true;
        force_opaque = (alpha_info == kCGImageAlphaNoneSkipFirst);
      } else if (alpha_info == kCGImageAlphaPremultipliedLast ||
                 alpha_info == kCGImageAlphaLast ||
                 alpha_info == kCGImageAlphaNoneSkipLast) {
        // Little-endian RGBA32 -> 内存字节序 [A/X, B, G, R]
        permute[0] = 3; permute[1] = 2; permute[2] = 1; permute[3] = 0;
        can_vimage = true;
        force_opaque = (alpha_info == kCGImageAlphaNoneSkipLast);
      }
    } else if (byte_order == kCGBitmapByteOrder32Big || byte_order == kCGBitmapByteOrderDefault) {
      if (alpha_info == kCGImageAlphaPremultipliedLast ||
          alpha_info == kCGImageAlphaLast ||
          alpha_info == kCGImageAlphaNoneSkipLast) {
        // Big-endian RGBA32 -> 内存字节序 [R, G, B, A/X]
        permute[0] = 0; permute[1] = 1; permute[2] = 2; permute[3] = 3;
        can_vimage = true;
        force_opaque = (alpha_info == kCGImageAlphaNoneSkipLast);
      } else if (alpha_info == kCGImageAlphaPremultipliedFirst ||
                 alpha_info == kCGImageAlphaFirst ||
                 alpha_info == kCGImageAlphaNoneSkipFirst) {
        // Big-endian ARGB32 -> 内存字节序 [A/X, R, G, B]
        permute[0] = 1; permute[1] = 2; permute[2] = 3; permute[3] = 0;
        can_vimage = true;
        force_opaque = (alpha_info == kCGImageAlphaNoneSkipFirst);
      }
    }

    if (can_vimage) {
      CGDataProviderRef provider = CGImageGetDataProvider(image);
      CFDataRef data = provider ? CGDataProviderCopyData(provider) : NULL;
      if (data) {
        size_t data_len = (size_t)CFDataGetLength(data);
        size_t min_len = height > 1 ? (height - 1) * src_row_bytes + dst_row_bytes : dst_row_bytes;
        if (data_len >= min_len) {
          vImage_Buffer src = {
            .data = (void *)CFDataGetBytePtr(data),
            .height = (vImagePixelCount)height,
            .width = (vImagePixelCount)width,
            .rowBytes = src_row_bytes
          };
          vImage_Buffer dst = {
            .data = out_rgba,
            .height = (vImagePixelCount)height,
            .width = (vImagePixelCount)width,
            .rowBytes = dst_row_bytes
          };
          vImage_Error err = vImagePermuteChannels_ARGB8888(&src, &dst, permute, kvImageNoFlags);
          if (err == kvImageNoError) {
            if (force_opaque) {
              vImageOverwriteChannelsWithScalar_ARGB8888(255, &dst, &dst, 0x1, kvImageNoFlags);
            }
            CFRelease(data);
            return 0;
          }
        }
        CFRelease(data);
      }
    }
  }

  CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  if (!cs) cs = CGColorSpaceCreateDeviceRGB();
  CGContextRef ctx = CGBitmapContextCreate(
      out_rgba,
      width,
      height,
      8,
      dst_row_bytes,
      cs,
      (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big
  );
  CGColorSpaceRelease(cs);
  if (!ctx) return -1;
  CGContextSetBlendMode(ctx, kCGBlendModeCopy);
  CGContextDrawImage(ctx, CGRectMake(0, 0, (CGFloat)width, (CGFloat)height), image);
  CGContextRelease(ctx);
  return 0;
}

// 启动空闲期（仅当已获录屏授权时）预热 replayd XPC 通道，消除首次按下快捷键的冷连接延迟；绝不在未授权时触发系统弹窗。
__attribute__((visibility("default")))
void lava_mac_warm(void) {
  @autoreleasepool {
    if (!CGPreflightScreenCaptureAccess()) return;
    if (@available(macOS 14.0, *)) {
      if (NSClassFromString(@"SCScreenshotManager") == nil ||
          NSClassFromString(@"SCShareableContent") == nil) {
        return;
      }
      static dispatch_once_t onceToken;
      dispatch_once(&onceToken, ^{
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        [SCShareableContent getShareableContentExcludingDesktopWindows:YES
                                                   onScreenWindowsOnly:YES
                                                     completionHandler:^(__unused SCShareableContent * _Nullable content,
                                                                         __unused NSError * _Nullable error) {
          dispatch_semaphore_signal(sem);
        }];
        dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1500 * NSEC_PER_MSEC)));
      });
    }
  }
}

__attribute__((visibility("default")))
void lava_mac_end_session(uint32_t session_id) {
  @autoreleasepool {
    id old = nil;
    os_unfair_lock_lock(&g_session_lock);
    if (session_id == 0 || g_cached_session_id == session_id) {
      old = g_cached_shareable_content;
      g_cached_shareable_content = nil;
      g_cached_session_id = 0;
    }
    os_unfair_lock_unlock(&g_session_lock);
    (void)old;
  }
}

// 单次 CGWindowListCopyWindowInfo 枚举在屏可见窗口（按 z 序从顶到底，输出 [x, y, w, h] CoreGraphics 点坐标）。
__attribute__((visibility("default")))
int32_t lava_mac_list_windows(int32_t self_pid, int32_t *out_rects, int32_t max_windows) {
  @autoreleasepool {
    if (!out_rects || max_windows <= 0) return 0;
    CFArrayRef list = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID
    );
    if (!list) return 0;

    CFIndex total = CFArrayGetCount(list);
    int32_t count = 0;
    for (CFIndex i = 0; i < total && count < max_windows; i++) {
      CFDictionaryRef dict = (CFDictionaryRef)CFArrayGetValueAtIndex(list, i);
      if (!dict) continue;

      CFNumberRef pidNum = (CFNumberRef)CFDictionaryGetValue(dict, kCGWindowOwnerPID);
      int32_t pid = 0;
      if (pidNum && CFNumberGetValue(pidNum, kCFNumberSInt32Type, &pid) && pid == self_pid) {
        continue;
      }

      CFNumberRef sharingNum = (CFNumberRef)CFDictionaryGetValue(dict, kCGWindowSharingState);
      int32_t sharing = 1;
      if (sharingNum && CFNumberGetValue(sharingNum, kCFNumberSInt32Type, &sharing) && sharing == 0) {
        continue;
      }

      CFNumberRef layerNum = (CFNumberRef)CFDictionaryGetValue(dict, kCGWindowLayer);
      int32_t layer = 0;
      if (layerNum && CFNumberGetValue(layerNum, kCFNumberSInt32Type, &layer)) {
        // 排除屏保/光标/系统遮罩级高层窗口，保留普通窗口 (0) 与悬浮面板/菜单/Spotlight (< 500)
        if (layer < 0 || layer >= 500) continue;
      }

      NSString *ownerName = (__bridge NSString *)CFDictionaryGetValue(dict, kCGWindowOwnerName);
      NSString *winName = (__bridge NSString *)CFDictionaryGetValue(dict, kCGWindowName);
      if (ownerName && [ownerName isEqualToString:@"Window Server"]) {
        if (!winName || [winName isEqualToString:@"StatusIndicator"] || [winName isEqualToString:@"Cursor"]) {
          continue;
        }
      }

      CFDictionaryRef boundsDict = (CFDictionaryRef)CFDictionaryGetValue(dict, kCGWindowBounds);
      if (!boundsDict) continue;
      CGRect rect = CGRectZero;
      if (!CGRectMakeWithDictionaryRepresentation(boundsDict, &rect)) continue;

      int32_t x = (int32_t)llround(rect.origin.x);
      int32_t y = (int32_t)llround(rect.origin.y);
      int32_t w = (int32_t)llround(rect.size.width);
      int32_t h = (int32_t)llround(rect.size.height);
      if (w <= 40 || h <= 24) continue;

      out_rects[count * 4 + 0] = x;
      out_rects[count * 4 + 1] = y;
      out_rects[count * 4 + 2] = w;
      out_rects[count * 4 + 3] = h;
      count++;
    }

    CFRelease(list);
    return count;
  }
}

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability"
#pragma clang diagnostic ignored "-Wunguarded-availability-new"

static CGImageRef _Nullable capture_via_sck_rect(
    CGRect cgBounds,
    int32_t reqW,
    int32_t reqH,
    int *out_tcc_denied
) {
  Class scMgrCls = NSClassFromString(@"SCScreenshotManager");
  Class scCfgCls = NSClassFromString(@"SCScreenshotConfiguration");
  SEL rectSel = @selector(captureScreenshotWithRect:configuration:completionHandler:);
  if (!scMgrCls || !scCfgCls || ![scMgrCls respondsToSelector:rectSel]) {
    return NULL;
  }

  id<LavaSCScreenshotConfigProto> cfg = (id<LavaSCScreenshotConfigProto>)[[scCfgCls alloc] init];
  if (!cfg) return NULL;
  cfg.width = (NSInteger)reqW;
  cfg.height = (NSInteger)reqH;
  cfg.showsCursor = NO;
  if ([cfg respondsToSelector:@selector(setIgnoreShadows:)]) cfg.ignoreShadows = NO;
  if ([cfg respondsToSelector:@selector(setDisplayIntent:)]) cfg.displayIntent = 1; // Local
  if ([cfg respondsToSelector:@selector(setDynamicRange:)]) cfg.dynamicRange = 0;  // SDR

  __block CGImageRef captured = NULL;
  __block NSError *capErr = nil;
  dispatch_semaphore_t sem = dispatch_semaphore_create(0);

  [(id<LavaSCScreenshotManagerRectProto>)scMgrCls
      captureScreenshotWithRect:cgBounds
                  configuration:cfg
              completionHandler:^(id _Nullable output, NSError * _Nullable error) {
    if (error) {
      capErr = error;
    } else if (output) {
      id<LavaSCScreenshotOutputProto> outObj = (id<LavaSCScreenshotOutputProto>)output;
      CGImageRef img = [outObj respondsToSelector:@selector(sdrImage)] ? [outObj sdrImage] : NULL;
      if (!img && [outObj respondsToSelector:@selector(hdrImage)]) {
        img = [outObj hdrImage];
      }
      if (img) captured = CGImageRetain(img);
    }
    dispatch_semaphore_signal(sem);
  }];

  if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(4000 * NSEC_PER_MSEC))) != 0) {
    return NULL;
  }
  if (capErr && [capErr.domain isEqualToString:@"com.apple.ScreenCaptureKit.SCStreamErrorDomain"] && capErr.code == -3801) {
    if (out_tcc_denied) *out_tcc_denied = 1;
    if (captured) CGImageRelease(captured);
    return NULL;
  }
  if (captured && is_under_painted(captured)) {
    CGImageRelease(captured);
    return NULL;
  }
  return captured;
}

static CGImageRef _Nullable capture_via_sck_filter(
    uint32_t display_id,
    uint32_t session_id,
    int32_t reqW,
    int32_t reqH,
    int *out_tcc_denied
) {
  if (@available(macOS 14.0, *)) {
    Class scMgrCls = NSClassFromString(@"SCScreenshotManager");
    Class scContentCls = NSClassFromString(@"SCShareableContent");
    if (!scMgrCls || !scContentCls ||
        ![scMgrCls respondsToSelector:@selector(captureImageWithFilter:configuration:completionHandler:)]) {
      return NULL;
    }

    SCShareableContent *content = nil;
    if (session_id != 0) {
      os_unfair_lock_lock(&g_session_lock);
      if (g_cached_session_id == session_id && g_cached_shareable_content != nil) {
        content = (SCShareableContent *)g_cached_shareable_content;
      }
      os_unfair_lock_unlock(&g_session_lock);
    }

    if (!content) {
      __block SCShareableContent *fetched = nil;
      __block NSError *fetchErr = nil;
      dispatch_semaphore_t sem = dispatch_semaphore_create(0);
      [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                                 onScreenWindowsOnly:YES
                                                   completionHandler:^(SCShareableContent * _Nullable res,
                                                                       NSError * _Nullable error) {
        fetched = res;
        fetchErr = error;
        dispatch_semaphore_signal(sem);
      }];
      if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(4000 * NSEC_PER_MSEC))) != 0) {
        return NULL;
      }
      if (fetchErr && [fetchErr.domain isEqualToString:@"com.apple.ScreenCaptureKit.SCStreamErrorDomain"] && fetchErr.code == -3801) {
        if (out_tcc_denied) *out_tcc_denied = 1;
        return NULL;
      }
      if (!fetched) return NULL;
      content = fetched;
      if (session_id != 0) {
        id old = nil;
        os_unfair_lock_lock(&g_session_lock);
        old = g_cached_shareable_content;
        g_cached_session_id = session_id;
        g_cached_shareable_content = content;
        os_unfair_lock_unlock(&g_session_lock);
        (void)old;
      }
    }

    SCDisplay *target = nil;
    for (SCDisplay *d in content.displays) {
      if (d.displayID == display_id) {
        target = d;
        break;
      }
    }
    if (!target) return NULL;

    SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:target excludingWindows:@[]];
    SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
    cfg.width = (size_t)(reqW > 0 ? reqW : target.width * 2);
    cfg.height = (size_t)(reqH > 0 ? reqH : target.height * 2);
    cfg.pixelFormat = kCVPixelFormatType_32BGRA;
    cfg.showsCursor = NO;
    cfg.colorSpaceName = kCGColorSpaceSRGB;
    if ([cfg respondsToSelector:@selector(setCaptureResolution:)]) {
      cfg.captureResolution = SCCaptureResolutionBest;
    }

    __block CGImageRef captured = NULL;
    __block NSError *capErr = nil;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    [SCScreenshotManager captureImageWithFilter:filter
                                  configuration:cfg
                              completionHandler:^(CGImageRef _Nullable sampleBuffer, NSError * _Nullable error) {
      if (error) {
        capErr = error;
      } else if (sampleBuffer) {
        captured = CGImageRetain(sampleBuffer);
      }
      dispatch_semaphore_signal(sem);
    }];

    if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(4000 * NSEC_PER_MSEC))) != 0) {
      return NULL;
    }
    if (capErr && [capErr.domain isEqualToString:@"com.apple.ScreenCaptureKit.SCStreamErrorDomain"] && capErr.code == -3801) {
      if (out_tcc_denied) *out_tcc_denied = 1;
      if (captured) CGImageRelease(captured);
      return NULL;
    }
    return captured;
  }
  return NULL;
}

#pragma clang diagnostic pop

// 返回值：0 成功；-2 out_rgba 容量不足（out_wh 已填入所需宽高）；-4 TCC 录屏权限被拒；其他负数 抓屏失败。
__attribute__((visibility("default")))
int32_t lava_mac_capture_display(
    uint32_t display_id,
    uint32_t session_id,
    double bounds_x,
    double bounds_y,
    double bounds_w,
    double bounds_h,
    int32_t target_w,
    int32_t target_h,
    uint8_t *out_rgba,
    size_t out_cap,
    int32_t *out_wh
) {
  @autoreleasepool {
    if (!out_wh) return -1;
    out_wh[0] = 0;
    out_wh[1] = 0;

    CGRect cgBounds = CGDisplayBounds(display_id);
    if (cgBounds.size.width <= 0 || cgBounds.size.height <= 0) {
      cgBounds = CGRectMake(bounds_x, bounds_y, bounds_w, bounds_h);
    }
    if (cgBounds.size.width <= 0 || cgBounds.size.height <= 0) {
      return -1;
    }

    int32_t reqW = target_w > 0 ? target_w : (int32_t)llround(cgBounds.size.width * 2.0);
    int32_t reqH = target_h > 0 ? target_h : (int32_t)llround(cgBounds.size.height * 2.0);
    int tccDenied = 0;

    CGImageRef captured = capture_via_sck_rect(cgBounds, reqW, reqH, &tccDenied);
    if (!captured && !tccDenied) {
      captured = capture_via_sck_filter(display_id, session_id, reqW, reqH, &tccDenied);
    }
    if (tccDenied) {
      return -4;
    }

    // macOS 13 等旧系统的兼容兜底（通过 dlsym 动态解析避免新 SDK 的废弃编译错误）
    if (!captured) {
      static LavaCGWindowListCreateImageFn legacyFn = NULL;
      static dispatch_once_t fnOnce;
      dispatch_once(&fnOnce, ^{
        legacyFn = (LavaCGWindowListCreateImageFn)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
      });
      if (legacyFn) {
        captured = legacyFn(
            cgBounds,
            kCGWindowListOptionOnScreenOnly,
            kCGNullWindowID,
            (CGWindowImageOption)(1 << 4) /* kCGWindowImageBestResolution */
        );
      }
    }

    if (!captured) return -1;
    int rc = unpack_cgimage_to_rgba(captured, out_rgba, out_cap, out_wh);
    CGImageRelease(captured);
    return rc;
  }
}

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability"
#pragma clang diagnostic ignored "-Wunguarded-availability-new"

// 实时区域动态翻译专用：仅截取显示器内的局部 sourceRect（点坐标，相对该显示器左上角），
// 并在 SCContentFilter 层按 self_pid 剔除本进程所有悬浮窗（规避 macOS 15/26 ScreenCaptureKit 忽略 NSWindow.sharingType 的问题）。
__attribute__((visibility("default")))
int32_t lava_mac_capture_region(
    uint32_t display_id,
    uint32_t session_id,
    int32_t self_pid,
    double roi_x,
    double roi_y,
    double roi_w,
    double roi_h,
    int32_t target_w,
    int32_t target_h,
    uint8_t *out_rgba,
    size_t out_cap,
    int32_t *out_wh
) {
  @autoreleasepool {
    if (!out_wh || roi_w <= 0 || roi_h <= 0) return -1;
    out_wh[0] = 0;
    out_wh[1] = 0;

    if (@available(macOS 14.0, *)) {
      Class scMgrCls = NSClassFromString(@"SCScreenshotManager");
      Class scContentCls = NSClassFromString(@"SCShareableContent");
      if (scMgrCls && scContentCls &&
          [scMgrCls respondsToSelector:@selector(captureImageWithFilter:configuration:completionHandler:)]) {
        SCShareableContent *content = nil;
        if (session_id != 0) {
          os_unfair_lock_lock(&g_session_lock);
          if (g_cached_session_id == session_id && g_cached_shareable_content != nil) {
            content = (SCShareableContent *)g_cached_shareable_content;
          }
          os_unfair_lock_unlock(&g_session_lock);
        }

        if (!content) {
          __block SCShareableContent *fetched = nil;
          __block NSError *fetchErr = nil;
          dispatch_semaphore_t sem = dispatch_semaphore_create(0);
          [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                                     onScreenWindowsOnly:YES
                                                       completionHandler:^(SCShareableContent * _Nullable res,
                                                                           NSError * _Nullable error) {
            fetched = res;
            fetchErr = error;
            dispatch_semaphore_signal(sem);
          }];
          if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(4000 * NSEC_PER_MSEC))) != 0) {
            return -1;
          }
          if (fetchErr && [fetchErr.domain isEqualToString:@"com.apple.ScreenCaptureKit.SCStreamErrorDomain"] && fetchErr.code == -3801) {
            return -4;
          }
          if (!fetched) return -1;
          content = fetched;
          if (session_id != 0) {
            id old = nil;
            os_unfair_lock_lock(&g_session_lock);
            old = g_cached_shareable_content;
            g_cached_session_id = session_id;
            g_cached_shareable_content = content;
            os_unfair_lock_unlock(&g_session_lock);
            (void)old;
          }
        }

        SCDisplay *target = nil;
        for (SCDisplay *d in content.displays) {
          if (d.displayID == display_id) {
            target = d;
            break;
          }
        }
        if (!target) return -1;

        NSMutableArray<SCRunningApplication *> *ownApps = [NSMutableArray array];
        if (self_pid > 0) {
          for (SCRunningApplication *app in content.applications) {
            if (app.processID == self_pid) {
              [ownApps addObject:app];
            }
          }
        }

        SCContentFilter *filter = nil;
        if (ownApps.count > 0) {
          // 按应用级排除：即使实时会话期间新建/展开控制胶囊窗，也同样被 WindowServer 自动剔除
          filter = [[SCContentFilter alloc] initWithDisplay:target excludingApplications:ownApps exceptingWindows:@[]];
        } else {
          NSMutableArray<SCWindow *> *ownWins = [NSMutableArray array];
          if (self_pid > 0) {
            for (SCWindow *w in content.windows) {
              if (w.owningApplication && w.owningApplication.processID == self_pid) {
                [ownWins addObject:w];
              }
            }
          }
          filter = [[SCContentFilter alloc] initWithDisplay:target excludingWindows:ownWins];
        }

        SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
        cfg.sourceRect = CGRectMake(roi_x, roi_y, roi_w, roi_h);
        cfg.width = (size_t)(target_w > 0 ? target_w : llround(roi_w * 2.0));
        cfg.height = (size_t)(target_h > 0 ? target_h : llround(roi_h * 2.0));
        cfg.pixelFormat = kCVPixelFormatType_32BGRA;
        cfg.showsCursor = NO;
        cfg.colorSpaceName = kCGColorSpaceSRGB;
        if ([cfg respondsToSelector:@selector(setCaptureResolution:)]) {
          cfg.captureResolution = SCCaptureResolutionBest;
        }

        __block CGImageRef captured = NULL;
        __block NSError *capErr = nil;
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        [SCScreenshotManager captureImageWithFilter:filter
                                      configuration:cfg
                                  completionHandler:^(CGImageRef _Nullable sampleBuffer, NSError * _Nullable error) {
          if (error) {
            capErr = error;
          } else if (sampleBuffer) {
            captured = CGImageRetain(sampleBuffer);
          }
          dispatch_semaphore_signal(sem);
        }];

        if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3000 * NSEC_PER_MSEC))) != 0) {
          return -1;
        }
        if (capErr && [capErr.domain isEqualToString:@"com.apple.ScreenCaptureKit.SCStreamErrorDomain"] && capErr.code == -3801) {
          if (captured) CGImageRelease(captured);
          return -4;
        }
        if (!captured) return -1;
        int rc = unpack_cgimage_to_rgba(captured, out_rgba, out_cap, out_wh);
        CGImageRelease(captured);
        return rc;
      }
    }

    // macOS 13 旧系统兜底：使用全局坐标截取选区
    CGRect dispBounds = CGDisplayBounds(display_id);
    CGRect globalRect = CGRectMake(dispBounds.origin.x + roi_x, dispBounds.origin.y + roi_y, roi_w, roi_h);
    static LavaCGWindowListCreateImageFn legacyFn = NULL;
    static dispatch_once_t fnOnce;
    dispatch_once(&fnOnce, ^{
      legacyFn = (LavaCGWindowListCreateImageFn)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
    });
    if (!legacyFn) return -1;
    CGImageRef captured = legacyFn(
        globalRect,
        kCGWindowListOptionOnScreenOnly,
        kCGNullWindowID,
        (CGWindowImageOption)(1 << 4)
    );
    if (!captured) return -1;
    int rc = unpack_cgimage_to_rgba(captured, out_rgba, out_cap, out_wh);
    CGImageRelease(captured);
    return rc;
  }
}

#pragma clang diagnostic pop

// CI 自测入口（scripts/check-mac.cjs 调用，不触发录屏权限弹窗）：
// 校验带行尾填充（bytesPerRow=128 > 17*4）的 BGRA CGImage 经 vImagePermuteChannels_ARGB8888 转换后像素 100% 精确，且 ScreenCaptureKit 可用。
__attribute__((visibility("default")))
int32_t lava_mac_self_test(void) {
  @autoreleasepool {
    if (NSClassFromString(@"SCScreenshotManager") == nil) return -10;
    enum { w = 17, h = 9, stride = 128 };
    uint8_t src[stride * h];
    memset(src, 0xcd, sizeof(src));
    for (size_t y = 0; y < (size_t)h; y++) {
      for (size_t x = 0; x < (size_t)w; x++) {
        size_t o = y * stride + x * 4;
        src[o + 0] = (uint8_t)(x * 7 + 3);  // B
        src[o + 1] = (uint8_t)(y * 13 + 5); // G
        src[o + 2] = (uint8_t)(x + y * 19); // R
        src[o + 3] = 0x00;                  // X（NoneSkipFirst 下必须被强制置为 255）
      }
    }
    CFDataRef cfData = CFDataCreate(NULL, src, (CFIndex)sizeof(src));
    if (!cfData) return -11;
    CGDataProviderRef provider = CGDataProviderCreateWithCFData(cfData);
    CFRelease(cfData);
    if (!provider) return -12;
    CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGImageRef img = CGImageCreate(
        w, h, 8, 32, stride, cs,
        (CGBitmapInfo)kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little,
        provider, NULL, false, kCGRenderingIntentDefault
    );
    CGColorSpaceRelease(cs);
    CGDataProviderRelease(provider);
    if (!img) return -13;

    int32_t wh[2] = {0, 0};
    // 容量不足时必须返回 -2 并输出真实宽高
    if (unpack_cgimage_to_rgba(img, NULL, 0, wh) != -2 || wh[0] != (int32_t)w || wh[1] != (int32_t)h) {
      CGImageRelease(img);
      return -14;
    }

    uint8_t out[w * h * 4];
    memset(out, 0, sizeof(out));
    int rc = unpack_cgimage_to_rgba(img, out, sizeof(out), wh);
    CGImageRelease(img);
    if (rc != 0) return -15;

    for (size_t y = 0; y < (size_t)h; y++) {
      for (size_t x = 0; x < (size_t)w; x++) {
        size_t o = (y * w + x) * 4;
        uint8_t expR = (uint8_t)(x + y * 19);
        uint8_t expG = (uint8_t)(y * 13 + 5);
        uint8_t expB = (uint8_t)(x * 7 + 3);
        if (out[o + 0] != expR || out[o + 1] != expG || out[o + 2] != expB || out[o + 3] != 255) {
          return -16;
        }
      }
    }
    return 0;
  }
}
