import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

const APP_PIN = '3230';
const PIN_LENGTH = 4;
const KEYPAD_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'back'] as const;

interface AppPinGateProps {
  onUnlock: () => void;
}

export const AppPinGate = ({ onUnlock }: AppPinGateProps) => {
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submitPin = (nextPin: string) => {
    if (nextPin === APP_PIN) {
      setError(null);
      onUnlock();
      return;
    }

    setPin('');
    setError('Incorrect code');
  };

  const handleDigit = (digit: string) => {
    if (pin.length >= PIN_LENGTH) return;
    const nextPin = `${pin}${digit}`;
    setPin(nextPin);
    setError(null);
    if (nextPin.length === PIN_LENGTH) {
      submitPin(nextPin);
    }
  };

  const handleBackspace = () => {
    setPin(current => current.slice(0, -1));
    setError(null);
  };

  return (
    <div className="fixed inset-0 z-100 flex items-center justify-center bg-background/95 px-4 backdrop-blur-md">
      <Card className="w-full max-w-sm rounded-2xl border-border/60 p-5">
        <div className="mb-5 text-center">
          <img
            alt="Blaze logo"
            className="mx-auto mb-3 h-14 w-14 rounded-xl"
            src="/favicon.png"
          />
          <p className="text-xl font-semibold">Enter code</p>
          <p className="text-sm text-muted-foreground">Enter the 4-digit code to open Blaze</p>
        </div>

        <div className="mb-5 flex items-center justify-center gap-3" aria-label="Entered code">
          {Array.from({ length: PIN_LENGTH }, (_, index) => (
            <span
              className={`size-3 rounded-full border ${
                index < pin.length ? 'border-primary bg-primary' : 'border-border bg-transparent'
              }`}
              key={index}
            />
          ))}
        </div>

        <div className="grid grid-cols-3 gap-2">
          {KEYPAD_KEYS.map((key, index) => {
            if (!key) {
              return <span key={`empty-${index}`} />;
            }

            if (key === 'back') {
              return (
                <Button
                  aria-label="Delete last digit"
                  key={key}
                  onClick={handleBackspace}
                  type="button"
                  variant="outline"
                >
                  Delete
                </Button>
              );
            }

            return (
              <Button
                className="h-12 text-lg"
                key={key}
                onClick={() => handleDigit(key)}
                type="button"
                variant="secondary"
              >
                {key}
              </Button>
            );
          })}
        </div>

        {error ? <p className="mt-3 text-center text-sm text-destructive">{error}</p> : null}
      </Card>
    </div>
  );
};
