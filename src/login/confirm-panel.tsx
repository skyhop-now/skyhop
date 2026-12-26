import { useEffect, useId, useState } from "react"
import { FormTitle } from "@/components/login-form"
import { Button } from "@/components/ui/button"
import { FieldGroup } from "@/components/ui/field"
import { CONFIRMED_KEY } from "@/lib/api"
import { authClient, failureOf, failureText, type AuthFailure } from "@/lib/auth-client"
import { t } from "@/lib/i18n"
import { enterApp } from "@/lib/purchase"

/** What Better Auth answers when a link is too old, or isn't one of ours. */
const OLD = ["TOKEN_EXPIRED", "INVALID_TOKEN", "USER_NOT_FOUND"]

type Result = "done" | "old" | AuthFailure

async function confirm(token: string): Promise<Result> {
  const failure = await failureOf(authClient.verifyEmail({ query: { token } }))
  if (failure !== null) return OLD.includes(failure) ? "old" : failure
  // The link has done its work, and shouldn't stay in the browser's history.
  history.replaceState(null, "", location.pathname + location.hash)
  try {
    localStorage.setItem(CONFIRMED_KEY, String(Date.now()))
  } catch {
    // Private mode: a planner that's open finds out when it's looked at again.
  }
  return "done"
}

/** Where the link in the confirmation email leads. It asks by itself, and says what came of it. */
export function ConfirmPanel({ token }: { token: string }) {
  const id = useId()
  const [result, setResult] = useState<"checking" | Result>("checking")
  useEffect(() => {
    let isOpen = true
    void confirm(token).then((now) => isOpen && setResult(now))
    return () => {
      isOpen = false
    }
  }, [token])

  const text =
    result === "checking"
      ? { title: t("Confirming Your Email Address"), intro: t("One moment.") }
      : result === "done"
        ? { title: t("Your Email Address Is Confirmed"), intro: t("Sky can now answer your questions.") }
        : result === "old"
          ? { title: t("This Link Has Expired"), intro: t("Ask Sky something in the planner to get a new one.") }
          : { title: t("Couldn't Confirm Your Email Address"), intro: failureText(result) }
  const failed = result !== "checking" && result !== "done" && result !== "old"
  return (
    <FieldGroup aria-busy={result === "checking"}>
      <div role="status">
        <FormTitle id={`${id}-title`} title={text.title} intro={text.intro} />
      </div>
      {result !== "checking" && (
        <Button
          className="w-full"
          onClick={() => {
            if (!failed) return void enterApp()
            setResult("checking")
            void confirm(token).then(setResult)
          }}
        >
          {failed ? t("Try Again") : t("Open SkyHop")}
        </Button>
      )}
    </FieldGroup>
  )
}
