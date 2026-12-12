import { Test, TestingModule } from '@nestjs/testing';
import { ReengagementSelectionService } from './reengagement-selection-service.service';
import { createMock } from 'src/common/testing/create-mock';

describe('ReengagementSelectionServiceService', () => {
  let service: ReengagementSelectionService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ReengagementSelectionService],
    })
      .useMocker(createMock)
      .compile();

    service = module.get<ReengagementSelectionService>(
      ReengagementSelectionService,
    );
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
