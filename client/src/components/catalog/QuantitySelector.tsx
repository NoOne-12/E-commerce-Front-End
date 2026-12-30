import { useEffect, useId, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { MAX_CART_ITEM_QUANTITY } from '../../types/cart.ts';

export interface QuantitySelectorProps {
  quantity: number;
  onChange: (nextQuantity: number) => void;
  min?: number;
  max?: number;
  disabled?: boolean;
  id?: string;
}

function clampQuantity(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  const truncated = Math.trunc(value);
  return Math.min(Math.max(truncated, min), max);
}

/**
 * Accessible numeric quantity stepper with min/max clamping and safe direct input normalization.
 */
export function QuantitySelector({
  quantity,
  onChange,
  min = 1,
  max = MAX_CART_ITEM_QUANTITY,
  disabled = false,
  id,
}: QuantitySelectorProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;

  const safeMin = Math.max(1, Math.trunc(min));
  const safeMax = Math.max(safeMin, Math.trunc(max));
  const normalizedQuantity = clampQuantity(quantity, safeMin, safeMax);

  const [inputValue, setInputValue] = useState<string>(() => String(normalizedQuantity));

  useEffect(() => {
    setInputValue(String(normalizedQuantity));
  }, [normalizedQuantity]);

  const handleDecrement = () => {
    if (disabled || normalizedQuantity <= safeMin) {
      return;
    }
    const next = clampQuantity(normalizedQuantity - 1, safeMin, safeMax);
    setInputValue(String(next));
    onChange(next);
  };

  const handleIncrement = () => {
    if (disabled || normalizedQuantity >= safeMax) {
      return;
    }
    const next = clampQuantity(normalizedQuantity + 1, safeMin, safeMax);
    setInputValue(String(next));
    onChange(next);
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (disabled) {
      return;
    }
    const raw = event.target.value;
    if (raw === '') {
      setInputValue('');
      return;
    }
    if (!/^\d+$/.test(raw)) {
      return;
    }

    setInputValue(raw);
    const parsed = Number.parseInt(raw, 10);
    if (parsed >= safeMin && parsed <= safeMax) {
      onChange(parsed);
    }
  };

  const handleInputBlur = () => {
    const parsed = inputValue === '' ? safeMin : Number.parseInt(inputValue, 10);
    const next = clampQuantity(parsed, safeMin, safeMax);
    setInputValue(String(next));
    if (next !== normalizedQuantity) {
      onChange(next);
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (['e', 'E', '+', '-', '.'].includes(event.key)) {
      event.preventDefault();
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={inputId} className="text-xs font-semibold uppercase tracking-wide text-neutral-600">
        Quantity
      </label>

      <div
        className={[
          'inline-flex items-center overflow-hidden rounded-xl border bg-white',
          disabled
            ? 'border-neutral-200 bg-[var(--color-surface-muted)] opacity-60'
            : 'border-neutral-300',
        ].join(' ')}
      >
        <button
          type="button"
          onClick={handleDecrement}
          disabled={disabled || normalizedQuantity <= safeMin}
          aria-label="Decrease quantity"
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center text-base font-semibold text-neutral-900 transition-colors hover:bg-[var(--color-surface-muted)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
        >
          <span aria-hidden="true">&minus;</span>
        </button>

        <input
          id={inputId}
          type="number"
          inputMode="numeric"
          min={safeMin}
          max={safeMax}
          step={1}
          value={inputValue}
          disabled={disabled}
          onChange={handleInputChange}
          onBlur={handleInputBlur}
          onKeyDown={handleInputKeyDown}
          aria-label="Quantity"
          className="min-h-[44px] w-14 border-x border-neutral-200 bg-transparent text-center text-sm font-semibold text-black focus:outline-none disabled:cursor-not-allowed [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />

        <button
          type="button"
          onClick={handleIncrement}
          disabled={disabled || normalizedQuantity >= safeMax}
          aria-label="Increase quantity"
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center text-base font-semibold text-neutral-900 transition-colors hover:bg-[var(--color-surface-muted)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
        >
          <span aria-hidden="true">+</span>
        </button>
      </div>
    </div>
  );
}

export default QuantitySelector;
