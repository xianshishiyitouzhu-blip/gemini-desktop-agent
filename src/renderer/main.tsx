import React from 'react'
import { createRoot } from 'react-dom/client'
import 'katex/dist/katex.min.css'
import './styles.css'
import './skins.css'
import { App } from './App'

interface ErrorBoundaryState {
  error: Error | null
}

class WorkbenchErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  public state: ErrorBoundaryState = { error: null }

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  public render(): React.ReactNode {
    if (this.state.error) {
      return (
        <div className="h-screen w-screen bg-main text-fg flex items-center justify-center p-6">
          <div className="max-w-xl w-full rounded-2xl border border-err/30 bg-raised p-6 space-y-3 gda-shadow">
            <h1 className="text-[15px] font-medium text-fg">界面渲染出错</h1>
            <p className="text-[12.5px] text-fg-3">渲染进程捕获到未处理的异常，可尝试恢复视图；若反复出现，请复制下方堆栈反馈。</p>
            <pre className="m-0 p-3 rounded-lg bg-sunken border border-line text-[12px] font-mono text-err whitespace-pre-wrap overflow-x-auto max-h-[50vh]">
              {this.state.error.stack || this.state.error.message}
            </pre>
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="h-8 px-3.5 rounded-lg bg-accent text-on-accent text-[13px] font-medium hover:bg-accent-hover"
            >
              重试恢复视图
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

const container = document.getElementById('root')
if (!container) {
  throw new Error('Root container #root not found in src/renderer/index.html')
}

createRoot(container).render(
  <React.StrictMode>
    <WorkbenchErrorBoundary>
      <App />
    </WorkbenchErrorBoundary>
  </React.StrictMode>
)
