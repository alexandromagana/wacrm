import { cookies } from "next/headers";

import {
  linkProblemFromParam,
  RECOVERY_COOKIE,
} from "@/lib/auth/password-reset";
import { LinkProblemCard } from "./link-problem-card";
import { ResetPasswordForm } from "./reset-password-form";

// Reached from /auth/callback, which adds `error` when the link in the
// email did not work.
export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { error } = await searchParams;
  if (error !== undefined) {
    return <LinkProblemCard problem={linkProblemFromParam(error)} />;
  }

  const cookieStore = await cookies();
  if (!cookieStore.has(RECOVERY_COOKIE)) {
    return <LinkProblemCard problem="expired" />;
  }

  return <ResetPasswordForm />;
}
