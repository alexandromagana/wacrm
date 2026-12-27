import Link from "next/link";
import { useTranslations } from "next-intl";
import { ArrowLeft, Clock } from "@/components/animated-icons";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { LinkProblem } from "@/lib/auth/password-reset";

const MESSAGE = {
  expired: "problemExpired",
  browser: "problemBrowser",
  invalid: "problemInvalid",
} as const satisfies Record<LinkProblem, string>;

export function LinkProblemCard({ problem }: { problem: LinkProblem }) {
  const t = useTranslations("ResetPassword");

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <Card className="w-full max-w-md border-border bg-card">
        <CardHeader className="items-center text-center">
          <div className="mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10">
            <Clock className="h-6 w-6 text-primary" />
          </div>
          <CardTitle className="text-xl text-foreground">
            {t("problemTitle")}
          </CardTitle>
          <CardDescription className="text-muted-foreground">
            {t(MESSAGE[problem])}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Link href="/forgot-password">
            <Button className="h-10 w-full bg-primary text-primary-foreground hover:bg-primary/90">
              {t("requestNewLink")}
            </Button>
          </Link>

          <Link
            href="/login"
            className="mt-6 flex items-center justify-center gap-2 text-sm text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-4 w-4" />
            {t("backToSignIn")}
          </Link>
        </CardContent>
      </Card>
    </div>
  );
}
