import { dbAdapter } from '../models';

import { currentConfig } from './app-async-context';

export async function authenticateUser(username, clearPassword) {
  try {
    let user;

    if (username.includes('@')) {
      user = await dbAdapter.getUserByEmail(username.trim());
    } else {
      user = await dbAdapter.getUserByUsername(username.trim());
    }

    if (user && (await user.isFrozen())) {
      const { adminEmail } = currentConfig();
      return {
        error: {
          message:
            'Your account has been suspended due to suspicious activity. ' +
            `Please contact support${adminEmail ? ` at ${adminEmail}` : ''} if you believe this is an error.`,
        },
      };
    }

    if (!user || (!user.isActive && !user.isResumable)) {
      return {
        error: { message: 'Invalid username or password.' },
      };
    }

    const validPwd = await user.validPassword(clearPassword);

    if (!validPwd) {
      return {
        error: { message: 'Invalid username or password.' },
      };
    }

    if (user.isResumable) {
      return {
        error: {
          message: 'Your account is now inactive but you can resume it.',
          userId: user.id,
          isResumable: true,
        },
      };
    }

    return { user };
  } catch {
    return {
      error: { message: 'Invalid username or password.' },
    };
  }
}
