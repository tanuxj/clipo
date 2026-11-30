import Link from 'next/link';
import { Button } from '@/components/ui/button';

const AUDIENCES = ['Podcasts', 'Lectures', 'Interviews', 'Webinars'];

const STEPS = [
  { n: '01', title: 'Upload', body: 'Drop in a long video or import it. Your original is never altered.' },
  { n: '02', title: 'Find highlights', body: 'Transcript and scenes are analyzed to surface self-contained moments, each with a reason.' },
  { n: '03', title: 'Edit', body: 'Trim, reframe for vertical, square or landscape, and fix captions.' },
  { n: '04', title: 'Export', body: 'Render an MP4 and download it, ready for the platform you choose.' },
];

export default function HomePage() {
  return (
    <div className="frame">
      <section className="px-6 py-20 text-center sm:py-28">
        <p className="label mx-auto mb-8 inline-flex items-center gap-2 rounded-full bg-muted px-3 py-1.5">
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-primary" />
          In development
        </p>
        <h1 className="display mx-auto max-w-4xl text-5xl sm:text-7xl">Long video in. Short clips out.</h1>
        <p className="mx-auto mt-8 max-w-xl text-lg text-muted-foreground">
          Clipo finds the moments worth sharing in your podcasts, lectures and interviews, reframes them
          for any format, and gives you captions you can edit.
        </p>
        <div className="mt-10 flex flex-wrap items-center justify-center gap-3">
          <Button asChild size="lg">
            <Link href="/register">Get started</Link>
          </Button>
          <Button asChild size="lg" variant="outline">
            <Link href="/login">Log in</Link>
          </Button>
        </div>
      </section>

      {/* Hairline-divided strip of cells. Describes who it is for - no fabricated logos or numbers. */}
      <section className="px-6 pb-16">
        <div className="grid divide-line overflow-hidden rounded-2xl border border-line bg-surface sm:grid-cols-5 sm:divide-x">
          <div className="label flex items-center bg-muted/60 p-6">Built for</div>
          {AUDIENCES.map((a) => (
            <div key={a} className="display border-t border-line p-6 text-xl first:border-t-0 sm:border-t-0">
              {a}
            </div>
          ))}
        </div>
      </section>

      <section className="border-t border-line">
        <div className="grid divide-line sm:grid-cols-2 sm:divide-x lg:grid-cols-4">
          {STEPS.map((s) => (
            <div key={s.n} className="border-b border-line p-6 last:border-b-0 sm:[&:nth-child(-n+2)]:border-b lg:border-b-0">
              <p className="label text-muted-foreground">{s.n}</p>
              <h2 className="display mt-10 text-2xl">{s.title}</h2>
              <p className="mt-3 text-sm text-muted-foreground">{s.body}</p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
