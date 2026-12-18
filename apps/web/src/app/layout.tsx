import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "SyncBoard — Multi-Tenant SaaS Project Tracker",
  description:
    "Real-time collaborative Kanban tracker built with Next.js, Node.js, PostgreSQL, Redis, and Socket.io",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
