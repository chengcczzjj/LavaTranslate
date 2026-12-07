import { createRoot } from 'react-dom/client'
import '../styles/base.css'
import './quick.css'
import { QuickApp } from './QuickApp'

createRoot(document.getElementById('root')!).render(<QuickApp />)
