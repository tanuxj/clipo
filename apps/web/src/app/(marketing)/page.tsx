import Link from 'next/link';
import { Button } from '@/components/ui/button';

export default function HomePage() {
  return (
    <section className="container py-20 sm:py-28">
      <div className="max-w-2xl">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">
          Long videos in. Short clips out.
        </h1>
        <p className="mt-5 text-lg text-muted-foreground">
          Upload a podcast, lecture or interview. Clipo finds the moments worth sharing, reframes them
          for vertical, square or landscape, and adds captions you can edit.
        </p>
        <div className="mt-8 flex gap-3">
          <Button asChild size="lg" variant="accent">
            <Link href="/register">Get started</Link>
          </Button>
          <Button asChild size="lg" variant="outline">
            <Link href="/login">Log in</Link>
          </Button>
        </div>
      </div>
    </section>
  );
}
