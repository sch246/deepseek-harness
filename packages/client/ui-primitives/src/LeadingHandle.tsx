/** Optional native type-icon handle, with owner-supplied gestures and rail geometry. */
import type { ButtonHTMLAttributes, CSSProperties, ReactNode, Ref } from 'react'
import css from './LeadingHandle.module.css'

/** CSS variables accepted on one full-height native leading rail. */
export type LeadingHandleStyle = CSSProperties & {
  [name: `--dsh-leading-handle-${string}`]: string | number | undefined
}

/** An opt-in handle. Clicks belong to the owner, never implicitly toggle disclosure. */
export interface LeadingHandleOptions {
  /** Localized accessible name, including pin state when applicable. */
  readonly label: string
  readonly pinned?: boolean | undefined
  /** Geometry is scoped to this rail; inherited CSS variables also work. */
  readonly style?: LeadingHandleStyle | undefined
  readonly buttonRef?: Ref<HTMLButtonElement> | undefined
  /** Standard button gestures; Shift and menu anchor are available on the original event. */
  readonly buttonProps?: Pick<ButtonHTMLAttributes<HTMLButtonElement>,
    'onClick' | 'onContextMenu' | 'onMouseEnter' | 'onMouseLeave' | 'onPointerDown' | 'onPointerUp'
    | 'onFocus' | 'onBlur' | 'onKeyDown' | 'draggable' | 'onDragStart' | 'onDragEnd' | 'title'> | undefined
}

/**
 * Render a type icon in a full-height external rail; the parent establishes position:relative.
 * @param props - Native icon and the extension's state, localized label, and gestures.
 * @returns A transparent rail with one always-visible sticky button.
 */
export function LeadingHandle({ icon, handle }: { icon: ReactNode; handle: LeadingHandleOptions }) {
  const props = handle.buttonProps
  return (
    <div className={css.rail} style={handle.style} data-leading-handle-rail>
      <div className={css.sticky}>
        <button
          {...props}
          ref={handle.buttonRef}
          type="button"
          className={css.button}
          aria-label={handle.label}
          data-leading-handle
          data-pinned={handle.pinned === true ? '' : undefined}
          onClick={(event) => { event.stopPropagation(); props?.onClick?.(event) }}
          onContextMenu={(event) => { event.stopPropagation(); props?.onContextMenu?.(event) }}
          onKeyDown={(event) => { event.stopPropagation(); props?.onKeyDown?.(event) }}
        >
          <span aria-hidden>{icon}</span>
        </button>
      </div>
    </div>
  )
}
