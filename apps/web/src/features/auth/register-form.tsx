'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { ApiError } from '@/lib/api-client';
import { useRegister } from './use-auth';

// Mirrors the API rules (apps/api auth.validation.ts); the server remains the authority.
const registerSchema = z.object({
  name: z.string().trim().min(1, 'Enter your name').max(120),
  email: z.string().trim().min(1, 'Enter your email').email('Enter a valid email'),
  password: z.string().min(10, 'Use at least 10 characters').max(128, 'Use 128 characters or fewer'),
});
type RegisterValues = z.infer<typeof registerSchema>;

export function RegisterForm() {
  const registerMutation = useRegister();
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm<RegisterValues>({ resolver: zodResolver(registerSchema) });

  const onSubmit = handleSubmit((values) =>
    registerMutation.mutate(values, {
      onError: (err) => {
        if (err instanceof ApiError && err.status === 409) {
          setError('email', { message: 'An account with this email already exists' });
        }
      },
    }),
  );

  const err = registerMutation.error;
  const formError =
    err instanceof ApiError
      ? err.status === 409
        ? null // shown on the email field
        : err.status === 429
          ? 'Too many attempts. Wait a minute and try again.'
          : err.message
      : err
        ? 'Something went wrong. Please try again.'
        : null;

  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
      <FormField label="Name" autoComplete="name" error={errors.name?.message} {...register('name')} />
      <FormField
        label="Email"
        type="email"
        autoComplete="email"
        error={errors.email?.message}
        {...register('email')}
      />
      <FormField
        label="Password"
        type="password"
        autoComplete="new-password"
        error={errors.password?.message}
        {...register('password')}
      />
      <p className="text-xs text-muted-foreground">At least 10 characters. A long passphrase works best.</p>

      {formError && (
        <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {formError}
        </p>
      )}

      <Button type="submit" className="w-full" disabled={registerMutation.isPending}>
        {registerMutation.isPending ? 'Creating account…' : 'Create account'}
      </Button>
    </form>
  );
}
