import { meowEnabled, meowUsers, sendMeowText } from '@/lib/meow';
import { activeWeixinUsers, sendWeixinText, weixinEnabled } from '@/lib/weixin';

export const meowProvider = {
  isEnabled: meowEnabled,
  activeUsers: meowUsers,
  send: sendMeowText,
};

export const wechatProvider = {
  isEnabled: weixinEnabled,
  activeUsers: activeWeixinUsers,
  send: sendWeixinText,
};
