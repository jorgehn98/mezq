import type { MailMessage } from '../../kernel/mail/mailer.ts';

export type Locale = 'es' | 'en';

interface Recipient {
  email: string;
  name: string;
  locale: Locale;
}

/** The recovery mail: the link carries the single-use token in its fragment, which never reaches a server log. */
export function recoveryMail(to: Recipient, link: string): MailMessage {
  const text =
    to.locale === 'es'
      ? `Hola, ${to.name}:\n\nHemos recibido una solicitud para restablecer la contraseña de tu cuenta de Mezq. Abre este enlace en la próxima hora para elegir una nueva:\n\n${link}\n\nSi no lo has pedido tú, ignora este mensaje: tu contraseña no cambia.\n`
      : `Hello ${to.name},\n\nWe received a request to reset the password of your Mezq account. Open this link within the next hour to choose a new one:\n\n${link}\n\nIf you did not ask for it, ignore this message: your password stays the same.\n`;
  return {
    to: [{ email: to.email, name: to.name }],
    subject: to.locale === 'es' ? 'Restablece tu contraseña de Mezq' : 'Reset your Mezq password',
    text,
  };
}

/**
 * The link that proves the mailbox before a TOTP enrollment (IDN-D14). Its token travels in the
 * fragment, which never reaches a server log.
 */
export function enrollMail(to: Recipient, link: string): MailMessage {
  const text =
    to.locale === 'es'
      ? `Hola, ${to.name}:\n\nPara terminar de entrar en Mezq tienes que activar la verificación en dos pasos. Abre este enlace en la próxima hora, inicia sesión si te lo pide y sigue los pasos:\n\n${link}\n\nSi no has intentado entrar, no abras el enlace y avisa a un administrador de tu organización: alguien conoce tu contraseña.\n`
      : `Hello ${to.name},\n\nTo finish signing in to Mezq you need to set up two-step verification. Open this link within the next hour, sign in if asked and follow the steps:\n\n${link}\n\nIf you did not try to sign in, do not open the link and tell an administrator of your organization: someone knows your password.\n`;
  return {
    to: [{ email: to.email, name: to.name }],
    subject: to.locale === 'es' ? 'Activa la verificación en dos pasos de Mezq' : 'Set up two-step verification for Mezq',
    text,
  };
}

/** Tells the user their account was locked and how to get it back. */
export function lockedMail(to: Recipient): MailMessage {
  const text =
    to.locale === 'es'
      ? `Hola, ${to.name}:\n\nHemos bloqueado tu cuenta de Mezq tras cinco intentos de acceso fallidos seguidos. Para recuperar el acceso, pide a un administrador de tu organización que la desbloquee. Si no hay otro administrador, el equipo de Mezq ya ha recibido un aviso. Si no perteneces a ninguna organización, escribe al equipo de Mezq.\n\nSi esos intentos no fueron tuyos, dilo también: alguien puede estar intentando entrar con tu cuenta.\n`
      : `Hello ${to.name},\n\nWe locked your Mezq account after five failed sign-in attempts in a row. To get access back, ask an administrator of your organization to unlock it. If there is no other administrator, the Mezq team has already been told. If you belong to no organization, write to the Mezq team.\n\nIf those attempts were not yours, say so too: someone may be trying to sign in with your account.\n`;
  return {
    to: [{ email: to.email, name: to.name }],
    subject: to.locale === 'es' ? 'Tu cuenta de Mezq está bloqueada' : 'Your Mezq account is locked',
    text,
  };
}