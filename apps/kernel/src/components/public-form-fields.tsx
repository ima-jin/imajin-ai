/** Shared native fields: no captcha, browser fingerprint, tracking or third-party script. */
export function PublicFormFields({ token, id }: Readonly<{ token: string; id: string }>) {
  return <>
    <input type="hidden" name="formToken" value={token} />
    <div className="hidden" aria-hidden="true">
      <label htmlFor={`${id}-website`}>Leave this empty</label>
      <input id={`${id}-website`} name="website" autoComplete="off" tabIndex={-1} />
    </div>
  </>;
}
