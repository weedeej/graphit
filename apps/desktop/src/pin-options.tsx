import { pinKinds, pinScopes, type PinKind, type PinScope } from './project-pins'
import './pin-options.css'

type Options = { kind: PinKind; scope: PinScope }

export function PinOptions({ kind, scope, chat, onChange }: Options & {
  chat: boolean
  onChange: (options: Options) => void
}) {
  return (
    <div className="pin-options">
      <select aria-label="Pin kind" value={kind}
        onChange={event => onChange({ kind: event.target.value as PinKind, scope })}>
        {pinKinds.map(item => <option key={item} value={item}>{item[0].toUpperCase() + item.slice(1)}</option>)}
      </select>
      <select aria-label="Pin scope" value={scope} disabled={chat}
        onChange={event => onChange({ kind, scope: event.target.value as PinScope })}>
        {pinScopes.filter(item => !chat || item === 'project').map(item => (
          <option key={item} value={item}>{item[0].toUpperCase() + item.slice(1)}</option>
        ))}
      </select>
    </div>
  )
}
