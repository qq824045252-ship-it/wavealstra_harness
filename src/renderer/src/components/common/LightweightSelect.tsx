import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useDismissOnClickOutside } from "@/hooks/useDismissOnClickOutside";

interface SelectOption {
  value: string;
  label: string;
}

interface Props {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  title?: string;
  className?: string;
  disabled?: boolean;
}

export function LightweightSelect({
  value,
  options,
  onChange,
  ariaLabel,
  title,
  className,
  disabled = false,
}: Props): React.JSX.Element {
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const current = selectedIndex >= 0 ? options[selectedIndex] : undefined;

  const close = useCallback((returnFocus: boolean): void => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }, []);

  const openMenu = useCallback((): void => {
    if (disabled || options.length === 0) return;
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0);
    setOpen(true);
  }, [disabled, options.length, selectedIndex]);

  useDismissOnClickOutside(open, () => close(false), rootRef);

  useEffect(() => {
    if (disabled && open) close(false);
  }, [close, disabled, open]);

  useEffect(() => {
    if (!open) return;
    setActiveIndex((prev) => Math.min(Math.max(prev, 0), Math.max(options.length - 1, 0)));
  }, [open, options.length]);

  useLayoutEffect(() => {
    if (!open) return;
    const list = listRef.current;
    const item = list?.children[activeIndex];
    if (!list || !(item instanceof HTMLElement)) return;
    const listBox = list.getBoundingClientRect();
    const itemBox = item.getBoundingClientRect();
    if (itemBox.top < listBox.top) list.scrollTop -= listBox.top - itemBox.top;
    else if (itemBox.bottom > listBox.bottom) list.scrollTop += itemBox.bottom - listBox.bottom;
  }, [activeIndex, open]);

  const select = (next: string): void => {
    if (next !== value) onChange(next);
    close(true);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (disabled || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      if (!open) return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openMenu();
        return;
      }
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((prev) => Math.min(Math.max(prev + step, 0), options.length - 1));
      return;
    }
    if (!open) return;
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setActiveIndex(event.key === "Home" ? 0 : options.length - 1);
      return;
    }
    if (event.key === "Tab") {
      close(false);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const next = options[activeIndex];
      if (next) select(next.value);
      else close(true);
    }
  };

  return (
    <div
      ref={rootRef}
      className={`lightweight-select${className ? ` ${className}` : ""}`}
      onKeyDown={handleKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        className="lightweight-select-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-option-${activeIndex}` : undefined}
        title={title}
        disabled={disabled}
        onClick={() => {
          if (open) close(true);
          else openMenu();
        }}
      >
        <span className="lightweight-select-value">{current ? current.label : value}</span>
        <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.6 5 7l3-3.4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open && (
        <div ref={listRef} id={listId} className="lightweight-select-menu" role="listbox" aria-label={ariaLabel}>
          {options.map((option, index) => (
            <div
              key={option.value}
              id={`${listId}-option-${index}`}
              className="lightweight-select-option"
              role="option"
              aria-selected={option.value === value}
              data-active={index === activeIndex ? "true" : undefined}
              onMouseEnter={() => setActiveIndex(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => select(option.value)}
            >
              {option.label}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default LightweightSelect;
