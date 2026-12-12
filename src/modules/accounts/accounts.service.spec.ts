import { Test, TestingModule } from '@nestjs/testing';
import { AccountsService } from './accounts.service';
import { createMock } from 'src/common/testing/create-mock';

describe('AccountsService', () => {
  let service: AccountsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [AccountsService],
    })
      .useMocker(createMock)
      .compile();

    service = module.get<AccountsService>(AccountsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
