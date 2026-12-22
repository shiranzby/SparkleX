import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/app.css'
import App from './App'
import { FloatingWidget } from './components/FloatingWidget'

const isFloatingWidget =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('window') === 'floating-widget'

createRoot(document.getElementById('root')!).render(
  <StrictMode>{isFloatingWidget ? <FloatingWidget /> : <App />}</StrictMode>
)
