import type { Metadata } from "next";
import "./globals.css";
import "./activity.css";
import "./office.css";
import "./desktop.css";

export const metadata: Metadata = {
  title: "Machiya Console",
  icons: { icon:"/agent-control.svg" },
  description: "Realtime local console for Machiya runs and workers."
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
