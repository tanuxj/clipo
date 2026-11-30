import type { Metadata } from 'next';
import Link from 'next/link';
import { RegisterForm } from '@/features/auth/register-form';

export const metadata: Metadata = { title: 'Create account' };

export default function RegisterPage() {
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h1 className="display text-3xl">Create account</h1>
        <p className="text-sm text-muted-foreground">We will set up a personal workspace for you.</p>
      </div>
      <RegisterForm />
      <p className="text-sm text-muted-foreground">
        Already have an account?{' '}
        <Link href="/login" className="text-foreground underline underline-offset-4">
          Log in
        </Link>
      </p>
    </div>
  );
}
