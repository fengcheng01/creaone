import type { HostBridge } from '../src/shared/contract.ts';

interface SafeStorage {
  encryptString(value: string): Buffer;
  decryptString(ciphertext: Buffer): string;
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
}

/** 桌面宿主必须使用系统钥匙串，普通 Node 测试使用显式前缀的可逆封装。 */
export function createKeychain(storage?: SafeStorage): HostBridge {
  const check = () => {
    if (storage && (!storage.isEncryptionAvailable() || storage.getSelectedStorageBackend?.() === 'basic_text')) {
      throw new Error('系统钥匙串不可用');
    }
    if (!storage && process.versions.electron) throw new Error('桌面宿主必须提供系统钥匙串');
  };
  return {
    encrypt(value) {
      check();
      return storage
        ? 'safe:v1:' + storage.encryptString(value).toString('base64')
        : 'test:v1:' + Buffer.from(value).toString('base64');
    },
    decrypt(ciphertext) {
      check();
      const prefix = storage ? 'safe:v1:' : 'test:v1:';
      if (!ciphertext.startsWith(prefix)) throw new Error('不支持的密钥存储格式');
      const bytes = Buffer.from(ciphertext.slice(prefix.length), 'base64');
      return storage ? storage.decryptString(bytes) : bytes.toString('utf8');
    },
  };
}
