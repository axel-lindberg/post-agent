import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Postpilot",
  description: "AI content agent for small-business social media marketing.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body className="bg-white text-slate-900 antialiased">{children}</body>
    </html>
  );
}
