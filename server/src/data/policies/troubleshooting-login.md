---
title: Login Troubleshooting
type: troubleshooting
---

## Password reset email not arriving

Check your spam or junk folder first, and make sure you typed the email address on the account. Reset emails come from no-reply@acme-cloud.example and the link is valid for 60 minutes. If nothing arrives within 5 minutes you can request a new link, but only one every 5 minutes. If your company filters external email, ask your IT team to allow mail from acme-cloud.example.

## Two-factor code rejected

Authenticator codes depend on the clock on your phone. Turn on automatic date and time in your phone's settings, then try the next code. If the device is lost or the codes still fail, sign in with one of your 10 recovery codes and set up 2FA again. If you have no recovery codes, contact support so we can verify your identity.

## Account locked after too many attempts

After 5 failed sign-in attempts the account is locked for 15 minutes. Wait and try again, or reset your password to unlock it immediately. Repeated lockouts you didn't cause may mean someone is guessing your password: reset it and sign out of all devices.

## SSO sign-in loop
<!-- tiers: enterprise -->

If signing in with SSO sends you back to the login page, clear cookies for acme-cloud.example and try a private window. Then check that your device clock is correct, because SAML assertions are rejected when clocks differ by more than 5 minutes, and that your identity provider's ACS URL matches the one shown under Settings > Security > Single sign-on. If it still fails, ask a workspace admin to check the identity provider logs, or call the dedicated support line.

## Sign-in checklist

If you can't sign in and none of the specific guides above match, work through these steps in order and stop as soon as you are back in.

1. Check the email address. Sign-in uses the email on the account, so a typo or a second address, such as a work and a personal one, is the most common cause. Try the address you used when you bought the plan.
2. Check the password by pasting it from your password manager instead of typing it. Caps lock and keyboard layout mistakes are easy to miss in a hidden field.
3. Look for a lockout message. After 5 failed attempts the account is locked for 15 minutes, and more attempts during the lockout don't extend it.
4. Reset your password with Forgot password. The reset link is valid for 60 minutes and can be used once.
5. If you use two-factor authentication, enter the current code from your authenticator app. If the code is rejected, check your phone's clock, then try a recovery code.
6. Try a private browser window, or another browser, to rule out cached cookies and extensions that interfere with the sign-in page.
7. Check status.acme-cloud.example for an incident. If sign-in is down for everyone, waiting is the only fix and new attempts won't help.
8. Still stuck? Contact support and include the email address on the account, the time of your last attempt and the exact message you see. Never include your password or a 2FA code.
