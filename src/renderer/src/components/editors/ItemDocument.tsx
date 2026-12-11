import { lazy } from 'react'
import type { ProjectNode } from '../../types/project'
import { NodeIcon, nodeDisplayName } from '../nodeVisual'

const UniverDocument = lazy(() => import('./UniverDocument'))

export default function ItemDocument({ node }: { node: ProjectNode }): JSX.Element {
  return (
    <div className="editor-page">
      <div className="editor-toolbar">
        <NodeIcon node={node} size={14} />
        <span className="et-title">{nodeDisplayName(node)}</span>
        <span style={{ color: 'var(--text-faint)' }}>
          {node.itemSource ?? ''}
          {node.unit ? ` - unit ${node.unit}` : ''}
        </span>
        <span className="editor-badge">Document</span>
      </div>
      <UniverDocument key={node.id} node={node} showItemTools />
    </div>
  )
}
