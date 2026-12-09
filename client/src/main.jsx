import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './tv/tv.css'
import App from './App.jsx'
import ErrorBoundary from './components/ErrorBoundary.jsx'

// Keep focus rings for keyboard and TV remote navigation, but avoid leaving a
// keyboard-style ring on controls after a touch or mouse click in WebView.
const rootElement = document.documentElement
rootElement.dataset.inputModality = 'pointer'

window.addEventListener('pointerdown', () => {
  rootElement.dataset.inputModality = 'pointer'
}, true)

window.addEventListener('keydown', (event) => {
  if (!event.metaKey && !event.altKey && !event.ctrlKey) {
    rootElement.dataset.inputModality = 'keyboard'
  }
}, true)

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
