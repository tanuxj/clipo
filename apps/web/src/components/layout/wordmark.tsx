import Link from 'next/link';
import { cn } from '@/lib/utils';

export function Wordmark({ href = '/', className }: { href?: string; className?: string }) {
  return (
    <Link href={href} className={cn('display text-2xl font-bold tracking-tight', className)}>
      Clipo
    </Link>
  );
}
