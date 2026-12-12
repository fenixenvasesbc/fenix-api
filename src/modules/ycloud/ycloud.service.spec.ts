import { Test, TestingModule } from '@nestjs/testing';
import { YcloudService } from './ycloud.service';
import { createMock } from 'src/common/testing/create-mock';

describe('YcloudService', () => {
  let service: YcloudService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [YcloudService],
    })
      .useMocker(createMock)
      .compile();

    service = module.get<YcloudService>(YcloudService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
