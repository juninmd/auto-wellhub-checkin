// src/checkin/services/process-checkin.service.ts

import { Injectable, Inject, UnauthorizedException, ForbiddenException, InternalServerErrorException, ServiceUnavailableException, HttpException } from '@nestjs/common';
import { BiometricsGrpcService } from '../../infrastructure/grpc/biometrics.contract';
import { CheckinRequestDto } from '../dto/checkin.dto';
import { ICheckinRepository } from '../interfaces/checkin-repository.interface';
import { IHardwareService } from '../../infrastructure/hardware/hardware.interface';
import { StudentService } from '../../students/services/student.service';
import { IWellhubAccessService } from '../../infrastructure/wellhub/wellhub-access.contract';
import { AbstractLoggerService } from '../../infrastructure/logger/logger.contract';

@Injectable()
export class ProcessCheckinService {
  constructor(
    @Inject('BiometricsGrpcService')
    private readonly biometricsService: BiometricsGrpcService,
    private readonly studentService: StudentService,
    @Inject(IHardwareService)
    private readonly hardwareService: IHardwareService,
    @Inject(ICheckinRepository)
    private readonly checkinRepository: ICheckinRepository,
    @Inject(IWellhubAccessService)
    private readonly wellhubService: IWellhubAccessService,
    @Inject('LoggerService')
    private readonly logger: AbstractLoggerService,
  ) {}

  async execute(dto: CheckinRequestDto): Promise<{ message: string; userId: string }> {
    this.logger.log(`Iniciando check-in via ${dto.type}`, 'ProcessCheckinService');

    // 1. Validação Biológica via gRPC
    const matchResponse = await this.biometricsService.validateBiometrics({
      biometricData: dto.biometricData,
      type: dto.type,
    });

    if (!matchResponse.success || !matchResponse.userId) {
      this.logger.warn('Falha no reconhecimento', 'ProcessCheckinService');
      throw new UnauthorizedException('Usuário não reconhecido. Tente novamente.');
    }

    const userId = matchResponse.userId;

    try {
      // 2. Validação de Regras de Negócio
      const studentStatus = await this.studentService.getStudentStatus(userId);
      if (!studentStatus.isActive) {
        await this.logFailedCheckin(userId, 'Plano inativo');
        throw new ForbiddenException('Acesso Negado: Plano inativo.');
      }

      const isTimeAllowed = await this.studentService.isCheckinAllowedAtCurrentTime(userId, studentStatus.planId);
      if (!isTimeAllowed) {
        await this.logFailedCheckin(userId, 'Horário não permitido');
        throw new ForbiddenException('Acesso Negado: Horário não permitido para este plano.');
      }

      // 3. Check-in Wellhub (somente alunos vinculados ao Wellhub)
      if (studentStatus.gympassId) {
        await this.assertWellhubCheckin(userId, studentStatus.gympassId);
      }

      // 4. Liberação Física
      const isTurnstileOpened = await this.hardwareService.openTurnstile();
      if (!isTurnstileOpened) {
        await this.logFailedCheckin(userId, 'Falha na catraca');
        throw new InternalServerErrorException('Falha de comunicação com a catraca.');
      }

      // 5. Registro de Histórico — a catraca já abriu: falhar aqui faria o aluno tentar de novo e passar duas vezes.
      await this.checkinRepository.logCheckin({
        studentId: userId,
        timestamp: new Date(),
        status: 'SUCCESS',
      }).catch(e => this.logger.error(`Check-in liberado sem registro no histórico: ${userId}`, e.stack, 'ProcessCheckinService'));

      this.logger.log(`Check-in liberado: ${userId}`, 'ProcessCheckinService');

      return {
        message: 'Acesso Liberado',
        userId: userId,
      };

    } catch (error) {
      // Already a deliberate answer (denied, turnstile down): keep its message for the student.
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error(`Erro interno: ${userId}`, error.stack, 'ProcessCheckinService');
      throw new InternalServerErrorException('Erro ao processar check-in.');
    }
  }

  private async assertWellhubCheckin(userId: string, gympassId: string): Promise<void> {
    let approved: boolean;
    try {
      ({ approved } = await this.wellhubService.validate(gympassId));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(`Falha ao validar check-in Wellhub: ${userId}`, reason, 'ProcessCheckinService');
      await this.logFailedCheckin(userId, 'Wellhub indisponível');
      throw new ServiceUnavailableException('Serviço Wellhub indisponível. Tente novamente.');
    }
    if (!approved) {
      await this.logFailedCheckin(userId, 'Check-in Wellhub não encontrado ou expirado');
      throw new ForbiddenException('Acesso Negado: faça o check-in no app Wellhub.');
    }
  }

  private async logFailedCheckin(userId: string, reason: string): Promise<void> {
    await this.checkinRepository.logCheckin({
      studentId: userId,
      timestamp: new Date(),
      status: 'FAILED',
      reason,
    }).catch(e => this.logger.error(`Erro ao logar falha para ${userId}`, e.stack, 'ProcessCheckinService'));
  }
}