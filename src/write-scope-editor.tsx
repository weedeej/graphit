import { useState, type MouseEventHandler } from 'react'
import { FolderPen } from 'lucide-react'
import { InspectorPopover } from './inspector-popover'
import { validWriteScope } from './shared'
import './write-scope-editor.css'

type WriteScopeProps = {
  value?: string[]
  onChange: (paths: string[] | undefined) => void
  disabled: boolean
}

function ScopeFields({ value, onChange }: Pick<WriteScopeProps, 'value' | 'onChange'>) {
  const [draft, setDraft] = useState(() => value?.join('\n') ?? '')
  const paths = draft.split('\n').map(line => line.trim()).filter(Boolean)
  const invalid = !validWriteScope(paths)
  const unchanged = paths.length === value?.length && paths.every((path, index) => path === value[index])

  function apply(scope?: string[]): MouseEventHandler<HTMLButtonElement> {
    return event => {
      event.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover()
      if (scope?.length === 0 && value?.length === 0) return
      onChange(scope)
    }
  }

  return (
    <>
      <div className="write-scope-row">
        <strong>Write scope</strong>
        <button type="button" disabled={!value} onClick={apply()}>Reset</button>
      </div>
      <textarea autoFocus spellCheck={false} aria-label="Files and folders" placeholder="One file or folder per line"
        value={draft} onChange={event => setDraft(event.target.value)} aria-invalid={invalid} />
      {invalid && <div role="alert">Invalid file or folder path.</div>}
      <div className="write-scope-row">
        <button type="button" aria-pressed={value?.length === 0} onClick={apply([])}>No writes</button>
        <button type="button" disabled={!paths.length || invalid || unchanged} onClick={apply(paths)}>Apply</button>
      </div>
    </>
  )
}

export function WriteScopeEditor({ value, onChange, disabled }: WriteScopeProps) {
  const icon = <FolderPen className={value ? 'scope-declared' : undefined} />
  return (
    <InspectorPopover label="Write scope" icon={icon} className="write-scope" disabled={disabled}>
      <ScopeFields value={value} onChange={onChange} />
    </InspectorPopover>
  )
}
