export type AuthDialogDraft = {
  login: string;
  username: string;
  email: string;
  registerStep: 0 | 1;
};

export type AuthDialogDraftForm = Pick<AuthDialogDraft, "login" | "username" | "email"> & {
  password: string;
  confirm: string;
};

export function createAuthDialogDraft(form: AuthDialogDraftForm, registerStep: 0 | 1): AuthDialogDraft {
  return {
    login: form.login,
    username: form.username,
    email: form.email,
    registerStep,
  };
}

export function restoreAuthDialogDraft(draft: AuthDialogDraft | null | undefined): {
  form: AuthDialogDraftForm;
  registerStep: 0 | 1;
} {
  return {
    form: {
      login: draft?.login ?? "",
      username: draft?.username ?? "",
      email: draft?.email ?? "",
      password: "",
      confirm: "",
    },
    registerStep: draft?.registerStep === 1 ? 1 : 0,
  };
}
