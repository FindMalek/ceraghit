import "@workspace/ui/globals.css"
import { QueryProvider } from "@workspace/orpc/react"
import { TooltipProvider } from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"
import type { Metadata } from "next"
import { headers } from "next/headers"
import Script from "next/script"
import { FONT_VARIABLES } from "@/lib/fonts"

export const dynamic = "force-dynamic"

export const metadata: Metadata = {
  title: { default: "Ceraghit · Dashboard", template: "%s · Ceraghit" },
  icons: { icon: "/logo.webp" },
  robots: { index: false, follow: false },
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const umamiUrl = process.env.UMAMI_URL?.replace(/\/$/, "")
  const umamiId = process.env.UMAMI_WEBSITE_ID
  const nonce = umamiUrl && umamiId ? ((await headers()).get("x-nonce") ?? undefined) : undefined
  return (
    <html lang="fr" className={cn(FONT_VARIABLES)}>
      <body className="min-h-svh text-[17px]">
        <QueryProvider>
          <TooltipProvider>{children}</TooltipProvider>
        </QueryProvider>
        {umamiUrl && umamiId ? (
          <Script src={`${umamiUrl}/script.js`} data-website-id={umamiId} strategy="afterInteractive" nonce={nonce} />
        ) : null}
      </body>
    </html>
  )
}
