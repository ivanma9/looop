---
title: Account Security
type: policy
---

## Password requirements

Passwords must be at least 12 characters long and can't be one of the 10,000 most common passwords or appear in a known data breach. We don't require special characters or regular password changes, because long, unique passwords are safer. A password manager is the easiest way to keep a different password for every site.

## Resetting your password

Choose Forgot password on the sign-in page and enter the email address on your account. We send a single-use reset link that is valid for 60 minutes. After you set a new password, every other signed-in device is signed out. If the email doesn't arrive, see the Troubleshooting Guide.

## Two-factor authentication

Two-factor authentication (2FA) adds a one-time code or a security key to your sign-in. Turn it on under Settings > Security > Two-factor authentication. We support authenticator apps such as Google Authenticator and 1Password, and FIDO2 security keys; SMS codes are not supported. 2FA is required for workspace admins on every plan.

### Recovery codes

When you turn on 2FA we show you 10 one-time recovery codes. Store them somewhere safe. If you lose your device, enter a recovery code in place of the 2FA code to sign in, then set up 2FA again. If you have no recovery codes left, contact support: we verify your identity manually, which usually takes 1 to 2 business days.

## Signed-in devices

Under Settings > Security > Active sessions you can see every device where your account is signed in and sign any of them out. Sessions end automatically after 30 days of inactivity.

## If you think your account was compromised

Reset your password right away, then choose Sign out of all devices under Settings > Security, and turn on 2FA if it isn't already on. Then contact support and say the account may be compromised, so the request is handled as a high-priority security incident. Acme Cloud staff and the support assistant will never ask for your password, your 2FA code or your full card number.

## Single sign-on (SSO)
<!-- tiers: enterprise -->

Enterprise workspaces can use single sign-on with any SAML 2.0 identity provider, including Okta, Microsoft Entra ID and Google Workspace, plus SCIM for automatic user provisioning and deprovisioning. A workspace admin turns SSO on under Settings > Security > Single sign-on. When SSO is enforced, members can only sign in through the identity provider.

## Audit logs
<!-- tiers: pro, enterprise -->

Audit logs record sign-ins, permission changes, member invitations and billing changes in your workspace. Pro workspaces keep 90 days of audit logs and Enterprise workspaces keep 1 year. Admins can download the logs as a CSV file under Settings > Security > Audit log.
