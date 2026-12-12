import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  Index,
  JoinColumn,
} from 'typeorm';
import { Lente } from './lente.entity';
import { Sede } from '../../sedes/entities/sede.entity';
import { MatrixTipo } from '../types';

/**
 * Stock solamente para los lentes
 */

@Entity('stock')
@Index(['lenteId', 'sedeId', 'matrix', 'row', 'col'], { unique: true })
@Index(['lenteId'])
@Index(['sedeId'])
@Index('idx_stock_sede_lente_matrix', ['sedeId', 'lenteId', 'matrix'])
@Index('idx_stock_graduacion', ['lenteId', 'matrix', 'esf', 'cyl'])
@Index('idx_stock_orden', ['orden'])
export class Stock {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  lenteId: number;

  @Column()
  sedeId: number;

  @Column({
    type: 'enum',
    enum: ['NEGATIVO', 'POSITIVO'],
  })
  matrix: MatrixTipo;

  @Column('int')
  row: number;

  @Column('int')
  col: number;

  @Column('int') // Para las queries en orden de combinaciones
  orden: number;

  // Orden visual pedido por dueño(orden raul)
  @Column({ name: 'orden_visual', type: 'int' })
  ordenVisual: number;

  @Column('decimal', { precision: 5, scale: 2, nullable: true })
  esf: number | null;

  @Column('decimal', { precision: 5, scale: 2, nullable: true })
  cyl: number | null;

  @Column('int', { default: 0 })
  cantidad: number;

  @Column({ length: 100, default: '' })
  ubicacion: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  /* Relaciones */
  @ManyToOne(() => Lente, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'lenteId' })
  lente: Lente;

  @ManyToOne(() => Sede, (sede) => sede.stocks, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'sedeId' })
  sede: Sede;
}
