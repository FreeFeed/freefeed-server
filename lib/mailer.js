import ejs from 'ejs';
import * as _ from 'lodash-es';
import { createTransport } from 'nodemailer';
import createDebug from 'debug';
import Raven from 'raven';
import config from 'config';

const debug = createDebug('freefeed:mailer');
const sentryIsEnabled = 'sentryDsn' in config;

const defaultSubjectTransformation = (subject) => {
  return _.truncate(subject, { length: 50 });
};

// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export default class Mailer {
  static formatUsername(name, address) {
    return { name, address };
  }

  static async sendMail(recipient, subject, locals, file, sendAsHtml = false, attachments = []) {
    locals.config = config;
    const plainText = await ejs.renderFile(file, { config, ...locals }, { async: true });
    const subjectTransformFn = _.get(
      locals,
      'mailerConfig.subjectTransformation',
      defaultSubjectTransformation,
    );
    const transformedSubject = subjectTransformFn(subject);

    const message = {
      to: Mailer.formatUsername(recipient.screenName, recipient.email),
      subject: transformedSubject,
      text: plainText,
      from: Mailer.formatUsername(config.mailer.fromName, config.mailer.fromEmail),
      headers: { 'X-Laziness-level': 1000 },
    };

    if (attachments.length) {
      message.attachments = attachments;
    }

    if (sendAsHtml) {
      delete message.text;
      message.html = plainText;
    }

    debug(`Sending Mail to ${recipient.email}…`);

    const transporter = createTransport(config.mailer.transport(config.mailer.options));

    try {
      const result = await transporter.sendMail(message);
      debug('Message sent successfully.');

      for (const listener of mailListeners) {
        listener(result);
      }
    } catch (e) {
      debug(`Error: ${e.message}`);
      console.error(`Failed to send email to ${recipient.email}:`, e);

      if (sentryIsEnabled) {
        Raven.captureException(e);
      }
    } finally {
      transporter.close();
    }
  }
}

// Collection of mail listeners for testing purposes
const mailListeners = [];

export function addMailListener(listener) {
  mailListeners.push(listener);
  // Return the unsubscribe function
  return () => mailListeners.splice(mailListeners.indexOf(listener) >>> 0, 1);
}
