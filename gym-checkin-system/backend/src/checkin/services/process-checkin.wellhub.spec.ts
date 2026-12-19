import { Test, TestingModule } from '@nestjs/testing';
import { ProcessCheckinService } from './process-checkin.service';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { IHardwareService } from '../../infrastructure/hardware/hardware.interface';
import { ICheckinRepository } from '../interfaces/checkin-repository.interface';
import { CheckinRequestDto } from '../dto/checkin.dto';
import { IWellhubAccessService } from '../../infrastructure/wellhub/wellhub-access.contract';
import { StudentService } from '../../students/services/student.service';

describe('ProcessCheckinService Wellhub', () => {
  let service: ProcessCheckinService;
  let mockBiometricsService: any;
  let mockStudentService: any;
  let mockHardwareService: any;
  let mockCheckinRepository: any;
  let mockWellhubService: any;
  let mockLogger: any;

  beforeEach(async () => {
    mockBiometricsService = {
      validateBiometrics: jest.fn().mockResolvedValue({ success: true, userId: 'user-1' }),
    };
    mockStudentService = {
      getStudentStatus: jest.fn().mockResolvedValue({ isActive: true, planId: 'plan-1' }),
      isCheckinAllowedAtCurrentTime: jest.fn().mockResolvedValue(true),
    };
    mockHardwareService = {
      openTurnstile: jest.fn().mockResolvedValue(true),
    };
    mockCheckinRepository = {
      logCheckin: jest.fn().mockResolvedValue({}),
    };
    mockWellhubService = {
      validate: jest.fn().mockResolvedValue({ approved: true, httpStatus: 200 }),
    };
    mockLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProcessCheckinService,
        { provide: 'BiometricsGrpcService', useValue: mockBiometricsService },
        { provide: StudentService, useValue: mockStudentService },
        { provide: IHardwareService, useValue: mockHardwareService },
        { provide: ICheckinRepository, useValue: mockCheckinRepository },
        { provide: IWellhubAccessService, useValue: mockWellhubService },
        { provide: 'LoggerService', useValue: mockLogger },
      ],
    }).compile();

    service = module.get<ProcessCheckinService>(ProcessCheckinService);
  });

  const dto: CheckinRequestDto = { biometricData: 'data', type: 'FACE' };
  const wellhubStudent = { isActive: true, planId: 'plan-1', gympassId: '1234567890123' };

  it('should not call Wellhub for students without gympassId', async () => {
    await service.execute(dto);
    expect(mockWellhubService.validate).not.toHaveBeenCalled();
  });

  it('should open the turnstile when Wellhub approves the check-in', async () => {
    mockStudentService.getStudentStatus.mockResolvedValueOnce(wellhubStudent);

    await expect(service.execute(dto)).resolves.toEqual({ message: 'Acesso Liberado', userId: 'user-1' });
    expect(mockWellhubService.validate).toHaveBeenCalledWith('1234567890123');
    expect(mockHardwareService.openTurnstile).toHaveBeenCalled();
  });

  it('should deny access and keep the turnstile closed when Wellhub denies', async () => {
    mockStudentService.getStudentStatus.mockResolvedValueOnce(wellhubStudent);
    mockWellhubService.validate.mockResolvedValueOnce({ approved: false, httpStatus: 404 });

    await expect(service.execute(dto)).rejects.toThrow(ForbiddenException);
    expect(mockHardwareService.openTurnstile).not.toHaveBeenCalled();
    expect(mockCheckinRepository.logCheckin).toHaveBeenCalledWith(expect.objectContaining({
      status: 'FAILED',
      reason: 'Check-in Wellhub não encontrado ou expirado',
    }));
  });

  it('should fail closed and log the upstream failure when Wellhub is unavailable', async () => {
    mockStudentService.getStudentStatus.mockResolvedValueOnce(wellhubStudent);
    mockWellhubService.validate.mockRejectedValueOnce(new Error('Wellhub Access Control API respondeu 503'));

    const result = service.execute(dto);
    await expect(result).rejects.toThrow(ServiceUnavailableException);
    await expect(result).rejects.toThrow('Serviço Wellhub indisponível. Tente novamente.');
    expect(mockWellhubService.validate).toHaveBeenCalledWith('1234567890123');
    expect(mockHardwareService.openTurnstile).not.toHaveBeenCalled();
    expect(mockCheckinRepository.logCheckin).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'FAILED', reason: 'Wellhub indisponível' }),
    );
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('Wellhub'),
      expect.stringContaining('503'),
      'ProcessCheckinService',
    );
  });
});
