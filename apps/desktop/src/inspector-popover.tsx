import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import './inspector-popover.css'

type PopoverProps = {
  label: string
  description?: string
  icon: ReactNode
  className: string
  disabled?: boolean
  children: ReactNode
}

export function InspectorPopover({ label, description, icon, className, disabled, children }: PopoverProps) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open && disabled) panel.current?.hidePopover()
  }, [open, disabled])

  return (
    <>
      <button type="button" className="inspector-popover-button" aria-label={label}
        title={description ? label + '\n' + description : label} aria-description={description}
        popoverTarget={id} aria-haspopup="dialog" aria-expanded={open} disabled={disabled}
        onKeyDown={event => {
          // Escape can arrive on the trigger before the native toggle event moves focus.
          if (open || (event.key === 'Escape' && panel.current?.matches(':popover-open'))) event.stopPropagation()
        }}>
        {icon}
      </button>
      <div id={id} ref={panel} className={'dropdown ' + className}
        role="dialog" aria-label={label} popover="auto" tabIndex={-1} onKeyDown={event => event.stopPropagation()}
        onBlur={({ currentTarget, relatedTarget }) => {
          if (relatedTarget instanceof HTMLButtonElement && relatedTarget.popoverTargetElement === currentTarget) return
          if (relatedTarget && !currentTarget.contains(relatedTarget)) currentTarget.hidePopover()
        }}
        onClick={event => {
          // Reset and Retry both disable or remove the focused button.
          if (event.target instanceof HTMLButtonElement) event.currentTarget.focus()
        }}
        onToggle={event => {
          const visible = event.newState === 'open'
          setOpen(visible)
          if (visible) event.currentTarget.focus()
        }}>
        {open && !disabled && children}
      </div>
    </>
  )
}
