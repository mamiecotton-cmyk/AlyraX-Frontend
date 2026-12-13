import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'AlyraX — Private Archive',
  description: 'A premium AI companion platform. Four archetypes. One perfect match.',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="h-full">
      <body className="h-full" style={{ background: 'var(--onyx)' }}>
        {children}
      </body>
    </html>
  );
}
