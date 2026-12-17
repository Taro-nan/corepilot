import React, { useId, useState } from 'react';
import { Icon } from '../components';

export function AuthField({ label, type = 'text', value, onChange, placeholder, autoComplete, help, extra, error, inputRef }: {
  label: string; type?: 'text' | 'email' | 'password'; value: string; onChange: (value: string) => void;
  placeholder?: string; autoComplete?: string; help?: string; extra?: React.ReactNode; error?: string;
  inputRef?: React.Ref<HTMLInputElement>;
}) {
  const id = useId();
  const [shown, setShown] = useState(false);
  const secret = type === 'password';
  const reveal = (shown ? '隐藏' : '显示') + label;
  return <div className="auth-field">
    <div className="auth-field-label"><label htmlFor={id}>{label}</label>{extra}</div>
    <div className="auth-input"><Icon name={secret ? 'lock' : type === 'email' ? 'mail' : 'user'} size={18} />
      <input id={id} ref={inputRef} type={secret && shown ? 'text' : type} value={value} onChange={e => onChange(e.target.value)}
        placeholder={placeholder} autoComplete={autoComplete} autoCapitalize="none" spellCheck={false}
        aria-invalid={!!error || undefined} aria-describedby={[help && id + '-hint', error && id + '-error'].filter(Boolean).join(' ') || undefined} />
      {secret && <button className="icon-btn" type="button" aria-label={reveal} aria-pressed={shown} onClick={() => setShown(!shown)}><Icon name={shown ? 'eyeoff' : 'eye'} size={18} /></button>}
    </div>
    {help && <small id={id + '-hint'}>{help}</small>}
    {error && <small id={id + '-error'} className="auth-error" role="alert">{error}</small>}
  </div>;
}
