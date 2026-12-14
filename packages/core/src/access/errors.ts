const messages = {
  invalid_input: "Input is invalid",
  invalid_password: "Password must be 12 to 128 characters",
  already_bootstrapped: "The first administrator already exists",
  invalid_credentials: "Username or password is incorrect",
  account_suspended: "Account is suspended",
  username_taken: "Username is not available",
  invalid_invitation: "Invitation is invalid or no longer usable",
  invalid_recovery: "Recovery details are invalid or no longer usable",
  access_denied: "Access is denied",
  forbidden: "You do not have permission to do this",
  not_found: "Target does not exist",
  last_owner: "A project must keep at least one owner",
  self_suspension: "Administrators cannot suspend themselves",
  last_admin: "The last active administrator cannot be suspended",
  busy: "Concurrent changes collided; try again",
  storage_failure: "Database rejected the request",
};

export type AccessErrorCode = keyof typeof messages;

/** Never carries secrets, SQL, parameters, or row data. */
export class AccessError extends Error {
  override readonly name = "AccessError";
  constructor(readonly code: AccessErrorCode) {
    super(messages[code]);
  }
}
