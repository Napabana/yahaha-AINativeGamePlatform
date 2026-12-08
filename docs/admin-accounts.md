# Administrator accounts

## Bootstrap the first administrator

On a new installation, have the intended administrator create their ordinary account at `/auth`. A trusted deployment operator with shell and database access independently verifies the person and their exact registered email. Set `SQLITE_PATH` to that installation’s database using the deployment’s normal configuration, then run the following from the project root. Replace the placeholder email with the verified address.

```sh
docker compose exec -T app node scripts/product/operator.mjs bootstrap verified-admin@example.test "Initial administrator setup"
```

Bootstrap checks for existing operators and prior CLI grants, and records the grant in the admin audit. The local `grant` command remains available to trusted deployment operators for documented recovery. For routine enrollment, use the web console. Installations with active administrators can proceed directly to the web console.

## Enroll successors in the web console

1. At `/auth`, select **Administrator / 管理员** and sign in with the account’s existing email and password. Operators who sign in as **Regular user / 普通用户** can open **Admin console / 管理后台** from their account page.
2. Open **Administrator management / 管理员管理**. For an existing account, verify its exact email, enter it under **Add an existing account**, review the address in the confirmation, and confirm the grant. Existing sessions reflect the current role on subsequent protected requests.
3. For a new account, confirm the email under **Invite a new administrator**. Copy the activation link and deliver it privately to the verified recipient. The recipient opens it, chooses their display name and password, and then signs in as **Administrator / 管理员**. The link is a bearer secret. It expires after 24 hours and works once. Reissuing an invite for the same address invalidates its previous link. Creating a public account for the address before activation causes activation to reject the collision. Verify the owner before using the existing-account grant flow.
4. Use **Revoke access** in the roster to remove administrator privileges. The account retains ordinary access. Revocation also invalidates outstanding invitations issued by that administrator. At least one active administrator must remain. Review changes under **Audit history**.

## Verify on the host

Run `npm test` for the product suite or `npm run test:admin` for the focused administrator suite. With Playwright and Chromium installed on the host, run `npm run test:browser-admin`. Set `PLAYWRIGHT_MODULE` if Playwright is available outside the checkout. The browser test starts a loopback-only app with an in-memory database and synthetic accounts. `ADMIN_ACCOUNTS_TEST_PORT` can select a free port if the default of `18783` is in use.

