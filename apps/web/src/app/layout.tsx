import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";
import { WalletProviders } from "@/components/wallet-providers";
import { OnchainGatewayProvider } from "@/lib/transaction-gateway";

const orbitron = localFont({
  src: "../fonts/orbitron-var.woff2",
  weight: "400 900",
  style: "normal",
  variable: "--font-orbitron",
  display: "swap",
  fallback: ["Trebuchet MS", "ui-sans-serif", "system-ui", "sans-serif"]
});

const grotesk = localFont({
  src: "../fonts/space-grotesk-var.woff2",
  weight: "300 700",
  style: "normal",
  variable: "--font-grotesk",
  display: "swap",
  fallback: ["ui-sans-serif", "system-ui", "-apple-system", "Segoe UI", "sans-serif"]
});

const mono = localFont({
  src: "../fonts/jetbrains-mono-var.woff2",
  weight: "100 800",
  style: "normal",
  variable: "--font-mono-jet",
  display: "swap",
  fallback: ["ui-monospace", "SFMono-Regular", "Menlo", "monospace"]
});

export const metadata: Metadata = {
  title: {
    default: "Orbit Crash Protocol",
    template: "%s / Orbit Crash"
  },
  description: "A transparent, client-verifiable Solana crash game and staking dashboard.",
  applicationName: "Orbit Crash Protocol"
};

export const viewport: Viewport = {
  colorScheme: "dark",
  themeColor: "#07040f",
  width: "device-width",
  initialScale: 1
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${orbitron.variable} ${grotesk.variable} ${mono.variable}`}>
      <body>
        <WalletProviders>
          <OnchainGatewayProvider>{children}</OnchainGatewayProvider>
        </WalletProviders>
      </body>
    </html>
  );
}
