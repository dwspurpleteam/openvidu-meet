import { describe, expect, it } from '@jest/globals';
import '../../../src/config/dependency-injector.config.js';
import { MEET_ENV } from '../../../src/environment.js';
import { ABSService } from '../../../src/services/storage/providers/abs/abs.service.js';
import { GCSService } from '../../../src/services/storage/providers/gcp/gcs.service.js';
import { S3Service } from '../../../src/services/storage/providers/s3/s3.service.js';

describe.each([
  ['S3', S3Service, MEET_ENV.S3_SUBBUCKET],
  ['GCS', GCSService, MEET_ENV.S3_SUBBUCKET],
  ['Azure', ABSService, MEET_ENV.AZURE_SUBCONTAINER_NAME]
])('%s object prefix', (_name, Service, prefix) => {
  const getFullKey = (name: string): string => {
    const service = Object.create(Service.prototype) as { getFullKey(name: string): string };
    return service.getFullKey(name);
  };

  it('keeps keys within the configured prefix', () => {
    expect(getFullKey('')).toBe(`${prefix}/`);
    expect(getFullKey(prefix)).toBe(`${prefix}/`);
    expect(getFullKey('recordings/file')).toBe(`${prefix}/recordings/file`);
    expect(getFullKey(`${prefix}/recordings/file`)).toBe(`${prefix}/recordings/file`);
    expect(getFullKey(`${prefix}-other/file`)).toBe(`${prefix}/${prefix}-other/file`);
  });
});
