import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@xyflow/react/dist/style.css'
import './styles/tokens.css'
import './styles/global.css'
import App from './App'

async function bootstrap(): Promise<void> {
  // 仅当编译期开关 VITE_USE_MOCK=true 时加载演示数据模块；真实构建不包含 mock 代码与演示口令。
  if (import.meta.env.VITE_USE_MOCK === 'true') {
    const { installMock } = await import('./api/mock')
    installMock()
  }
  const container = document.getElementById('root')
  if (!container) throw new Error('未找到应用挂载节点 #root')
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}

void bootstrap()
