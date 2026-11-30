'use client';

import { useEffect, useState } from 'react';
import { Button, type ButtonProps } from './button';

interface ConfirmButtonProps extends Omit<ButtonProps, 'onClick'> {
  onConfirm: () => void;
  confirmLabel?: string;
  children: React.ReactNode;
}

/** Two-step destructive action: first click arms it, second click confirms; it disarms itself after 4s. */
export function ConfirmButton({ onConfirm, confirmLabel = 'Confirm', children, ...props }: ConfirmButtonProps) {
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);

  return (
    <Button
      {...props}
      variant={armed ? 'ink' : props.variant}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onConfirm();
        } else {
          setArmed(true);
        }
      }}
    >
      {armed ? confirmLabel : children}
    </Button>
  );
}
