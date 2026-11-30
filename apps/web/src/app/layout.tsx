import type { Metadata, Viewport } from 'next';
import { Archivo, IBM_Plex_Mono, Inter } from 'next/font/google';
import type { ReactNode } from 'react';
import { Providers } from './providers';
import '@/styles/globals.css';

const body = Inter({ subsets: ['latin'], variable: '--font-body', display: 'swap' });
// Variable width axis lets the display face run wide (see .display in globals.css).
const display = Archivo({ subsets: ['latin'], axes: ['wdth'], variable: '--font-display', display: 'swap' });
const mono = IBM_Plex_Mono({
  subsets: ['latin'],
  weight: ['400', '500'],
  variable: '--font-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: { default: 'Clipo', template: '%s · Clipo' },
  description: 'Turn long videos into short, editable, platform-ready clips.',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${body.variable} ${display.variable} ${mono.variable}`}>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
