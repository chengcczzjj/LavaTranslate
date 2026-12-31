import { createRoot } from 'react-dom/client'
import '../styles/base.css'
import './live.css'
import { LiveApp } from './LiveApp'

createRoot(document.getElementById('root')!).render(<LiveApp />)
