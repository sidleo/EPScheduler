import type { ReactNode } from 'react'
import { ArrowLeftOutlined } from '@ant-design/icons'
import { Link } from 'react-router-dom'

export function PageHeader({
  title,
  description,
  extra,
  eyebrow,
  back,
}: {
  title: ReactNode
  description?: ReactNode
  extra?: ReactNode
  eyebrow?: ReactNode
  back?: { to: string; label: string }
}) {
  return (
    <header className="page-header">
      <div className="page-header__main">
        {back && (
          <Link to={back.to} className="page-header__back">
            <ArrowLeftOutlined aria-hidden /> {back.label}
          </Link>
        )}
        {eyebrow && <div className="page-header__eyebrow">{eyebrow}</div>}
        <h1 className="page-header__title">{title}</h1>
        {description && <p className="page-header__desc">{description}</p>}
      </div>
      {extra && <div className="page-header__extra">{extra}</div>}
    </header>
  )
}
