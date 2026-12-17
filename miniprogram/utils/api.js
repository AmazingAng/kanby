const { origin } = require('../config');
const tokenKey = 'kanbyMiniToken';
function api(path, method = 'GET', data) {
  return new Promise((resolve, reject) => {
    if (
      !/^https:\/\/[^/]+$/.test(origin) ||
      (!(path === 'attachments' && method === 'DELETE') &&
        !/^(auth|tasks)(\?|$)/.test(path))
    ) {
      reject(new Error('小程序地址配置无效'));
      return;
    }
    const token = wx.getStorageSync(tokenKey);
    wx.request({
      url: `${origin}/api/mini/${path}`,
      method,
      data,
      timeout: 15000,
      header: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      success(response) {
        if (response.statusCode >= 200 && response.statusCode < 300) {
          resolve(response.data);
          return;
        }
        if (
          response.statusCode === 401 &&
          wx.getStorageSync(tokenKey) === token
        )
          wx.removeStorageSync(tokenKey);
        reject(
          Object.assign(new Error(response.data?.error || '请求失败，请重试'), {
            status: response.statusCode,
          }),
        );
      },
      fail() {
        reject(new Error('网络连接失败，请检查网络后重试'));
      },
    });
  });
}
/** Uploads one screenshot of a card; resolves with its `attachment:<id>`. */
function uploadScreenshot(projectId, taskId, filePath) {
  return new Promise((resolve, reject) => {
    if (!/^https:\/\/[^/]+$/.test(origin)) {
      reject(new Error('小程序地址配置无效'));
      return;
    }
    const token = wx.getStorageSync(tokenKey);
    wx.uploadFile({
      url: `${origin}/api/mini/attachments`,
      filePath,
      name: 'file',
      formData: { projectId, taskId },
      timeout: 60000,
      header: token ? { Authorization: `Bearer ${token}` } : {},
      success(response) {
        let data = null;
        try {
          data = JSON.parse(response.data);
        } catch {
          data = null;
        }
        if (response.statusCode === 201 && data?.ref) {
          resolve(data.ref);
          return;
        }
        reject(new Error(data?.error || '截图上传失败，请重试'));
      },
      fail() {
        reject(new Error('网络连接失败，请检查网络后重试'));
      },
    });
  });
}
module.exports = { api, tokenKey, uploadScreenshot };
