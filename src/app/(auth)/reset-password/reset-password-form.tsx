"use client";

import { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useTranslations } from "next-intl";
import gamaEnergiaIcon from "../../../../public/gama-energia-icon.png";
import { CircleCheckBig } from "@/components/animated-icons";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  checkNewPassword,
  MIN_PASSWORD,
  RECOVERY_COOKIE,
  RECOVERY_COOKIE_PATH,
  updateProblem,
} from "@/lib/auth/password-reset";
import { createClient } from "@/lib/supabase/client";
import { LinkProblemCard } from "./link-problem-card";

export function ResetPasswordForm() {
  const t = useTranslations("ResetPassword");

  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<
    "editing" | "saving" | "saved" | "sessionEnded"
  >("editing");
  const supabase = createClient();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    const invalid = checkNewPassword(password, confirmation);
    if (invalid) {
      setError(t(invalid, { min: MIN_PASSWORD }));
      return;
    }

    setError(null);
    setStatus("saving");
    const { error } = await supabase.auth.updateUser({ password });

    if (error) {
      const problem = updateProblem(error);
      if (problem === "sessionEnded") {
        setStatus("sessionEnded");
        return;
      }
      setError(t(problem, { message: error.message }));
      setStatus("editing");
      return;
    }

    // The link did its job: reloading the page must not offer the form
    // again.
    document.cookie = `${RECOVERY_COOKIE}=; path=${RECOVERY_COOKIE_PATH}; max-age=0`;
    setStatus("saved");
  };

  if (status === "sessionEnded") {
    return <LinkProblemCard problem="expired" />;
  }

  if (status === "saved") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background px-4">
        <Card className="w-full max-w-md border-border bg-card">
          <CardHeader className="items-center text-center">
            <div className="mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10">
              <CircleCheckBig className="h-6 w-6 text-primary" />
            </div>
            <CardTitle className="text-xl text-foreground">
              {t("successTitle")}
            </CardTitle>
            <CardDescription className="text-muted-foreground">
              {t("successDescription")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Link href="/dashboard">
              <Button className="h-10 w-full bg-primary text-primary-foreground hover:bg-primary/90">
                {t("goToDashboard")}
              </Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <Card className="w-full max-w-md border-border bg-card">
        <CardHeader className="items-center text-center">
          <div className="mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10">
            <Image
              src={gamaEnergiaIcon}
              alt=""
              className="h-9 w-9 object-contain"
              priority
            />
          </div>
          <CardTitle className="text-xl text-foreground">
            {t("title")}
          </CardTitle>
          <CardDescription className="text-muted-foreground">
            {t("description", { min: MIN_PASSWORD })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            {error && (
              <div
                role="alert"
                className="rounded-lg border border-danger/20 bg-danger/10 px-4 py-3 text-sm text-danger"
              >
                {error}
              </div>
            )}

            <div className="flex flex-col gap-2">
              <Label htmlFor="new-password" className="text-muted-foreground">
                {t("newPassword")}
              </Label>
              <Input
                id="new-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                className="border-border bg-muted text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-primary/20"
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label
                htmlFor="confirm-password"
                className="text-muted-foreground"
              >
                {t("confirmPassword")}
              </Label>
              <Input
                id="confirm-password"
                type="password"
                autoComplete="new-password"
                value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)}
                required
                className="border-border bg-muted text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-primary/20"
              />
            </div>

            <Button
              type="submit"
              disabled={status === "saving"}
              className="mt-2 h-10 w-full bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {status === "saving" ? t("saving") : t("save")}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
