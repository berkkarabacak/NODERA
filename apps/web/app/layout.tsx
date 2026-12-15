import type { Metadata } from "next";
import "./globals.css";
import "./tracker.css";

export const metadata: Metadata = {
  title: "Nodera",
  description: "People and agents planning work together.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
