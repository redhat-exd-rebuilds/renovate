import { codeBlock } from 'common-tags';
import { fs } from '~test/util.ts';
import { RpmDatasource } from '../../datasource/rpm/index.ts';
import { extractPackageFile } from './extract.ts';

vi.mock('../../../util/fs/index.ts');

describe('modules/manager/rpm-lockfile/extract', () => {
  describe('extractPackageFile()', () => {
    beforeEach(() => {
      fs.getSiblingFileName.mockImplementation(
        (fileName: string, siblingName: string) => {
          const dir = fileName.includes('/')
            ? fileName.slice(0, fileName.lastIndexOf('/') + 1)
            : '';
          return `${dir}${siblingName}`;
        },
      );
    });

    it('returns empty deps when lockfile is missing', async () => {
      fs.readLocalFile.mockResolvedValueOnce(null);

      await expect(extractPackageFile('', 'rpms.in.yaml')).resolves.toEqual({
        deps: [],
        lockFiles: ['rpms.lock.yaml'],
      });
    });

    it('returns empty deps when lockfile is invalid', async () => {
      fs.readLocalFile.mockResolvedValueOnce('not: valid: yaml: [');

      await expect(extractPackageFile('', 'rpms.in.yml')).resolves.toEqual({
        deps: [],
        lockFiles: ['rpms.lock.yml'],
      });
    });

    it('extracts locked RPM packages from the lockfile', async () => {
      const lockFileContent = codeBlock`
        lockfileVersion: 1
        lockfileVendor: RedHat
        arches:
          - arch: x86_64
            packages:
              - url: http://example/openssl
                repoid: baseos
                size: 123
                checksum: sha256:abc
                name: openssl
                evr: "1:3.0.7-18.el9_2"
                sourcerpm: openssl-3.0.7-18.el9_2.src.rpm
              - url: http://example/bash
                repoid: baseos
                size: 456
                checksum: sha256:def
                name: bash
                evr: "5.1.8-6.el9_1"
                sourcerpm: bash-5.1.8-6.el9_1.src.rpm
          - arch: aarch64
            packages:
              - url: http://example/openssl-aarch64
                repoid: baseos
                size: 120
                checksum: sha256:ghi
                name: openssl
                evr: "1:3.0.7-18.el9_2"
                sourcerpm: openssl-3.0.7-18.el9_2.src.rpm
              - url: http://example/bash-old
                repoid: baseos
                size: 400
                checksum: sha256:jkl
                name: bash
                evr: "5.1.8-5.el9"
                sourcerpm: bash-5.1.8-5.el9.src.rpm
      `;
      fs.readLocalFile.mockResolvedValueOnce(lockFileContent);

      const result = await extractPackageFile('', 'subdir/rpms.in.yaml');

      expect(result).toEqual({
        lockFiles: ['subdir/rpms.lock.yaml'],
        deps: [
          {
            depName: 'openssl',
            packageName: 'openssl',
            currentValue: '1:3.0.7-18.el9_2',
            currentVersion: '1:3.0.7-18.el9_2',
            lockedVersion: '1:3.0.7-18.el9_2',
            datasource: RpmDatasource.id,
            versioning: 'rpm',
            skipReason: 'lockfile-only',
            skipStage: 'extract',
          },
          {
            depName: 'bash',
            packageName: 'bash',
            currentValue: '5.1.8-6.el9_1',
            currentVersion: '5.1.8-6.el9_1',
            lockedVersion: '5.1.8-6.el9_1',
            datasource: RpmDatasource.id,
            versioning: 'rpm',
            skipReason: 'lockfile-only',
            skipStage: 'extract',
          },
          {
            depName: 'bash',
            packageName: 'bash',
            currentValue: '5.1.8-5.el9',
            currentVersion: '5.1.8-5.el9',
            lockedVersion: '5.1.8-5.el9',
            datasource: RpmDatasource.id,
            versioning: 'rpm',
            skipReason: 'lockfile-only',
            skipStage: 'extract',
          },
        ],
      });
    });
  });
});
