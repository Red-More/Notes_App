import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { primeSafeAreaInsets } from './system/safeArea'

// Mobile shell: native drag (images, links, selected text) is browser
// behaviour that makes the fixed layout feel movable. Editing controls keep
// their own pointer gestures, so suppressing the default drag is safe.
document.addEventListener('dragstart', (event) => event.preventDefault())

// Android learns the status/navigation bar heights from the native bridge.
// Apply them before the first render: doing it from a mount effect painted the
// shell once at 0px insets and then shifted the whole page. Resolves at once
// outside the Android shell.
void primeSafeAreaInsets().finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
      {/* Overlays portal here so they escape the pager's stacking context and
          always paint above the tabbar. */}
      <div id="overlay-layer" className="overlay-layer" />
    </StrictMode>,
  )
})
