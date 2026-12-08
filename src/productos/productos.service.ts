import {
  BadRequestException,
  Injectable,
  NotFoundException,
  InternalServerErrorException,
  ConflictException,
} from '@nestjs/common';
import {
  DataSource,
  ILike,
  IsNull,
  MoreThan,
  LessThan,
  Repository,
  In,
  Not,
  Or,
} from 'typeorm';
import { v4 } from 'uuid';
import {
  CrearLenteDto,
  CrearAccesorioDto,
  UpdateMonturaDto,
  UpdateAccesorioDto,
  DatosParaCrearMonturaDto,
  CrearProductoDto,
  DatosParaCrearAccesorioDto,
  UpdateLenteDto,
  CrearMonturaExcelDto,
  CrearAccesorioExcelDto,
} from './dto';
import { Buffer } from 'buffer';
import * as ExcelJS from 'exceljs';
import { Producto, Lente, Stock, Montura, LentePrecio } from './entities';
import { Sede } from '../sedes/entities/sede.entity';
import { buildStockSeed } from '../seeds';
import {
  Codigos,
  TipoProducto,
  FormaFacial,
  SexoMontura,
  ClasificacionMonturas,
  ClasificacionAccesorios,
  CHUNK_SIZE,
  EstadoInventario,
} from '../common/constants';
import { InjectRepository } from '@nestjs/typeorm';
import { Accesorio } from './entities/accesorio.entity';
import { ActualizarStockProductosDto } from './dto/update-stock-productos';
import { AccesorioSeed } from 'src/seeds/accesorios/accesorios';
import { validarExcelInsercion } from './utils/monturas/excel/validaciones';
import {
  crearMonturasExcelSchema,
  HEADERS_MONTURA_EXCEL,
} from './utils/monturas/excel/crearMonturasExcelSchema';
import { editarMonturasExcelSchema } from './utils/monturas/excel/editarMonturasExcelSchema';
import {
  crearAccesoriosExcelSchema,
  HEADERS_ACCESORIO_EXCEL,
} from './utils/accesorios/excel/crearAccesoriosExcelSchema';
import { editarAccesoriosExcelSchema } from './utils/accesorios/excel/editarAccesoriosExcelSchema';
import { FilaExcelEditarMontura, FilaExcelEditarAccesorio } from './types';

import { KardexService } from 'src/kardex/kardex.service';
import { Kardex, OrigenEventoKardex } from 'src/kardex/entities/kardex.entity';

type StockCell = {
  id: number;
  cantidad: number;
  esf: number | null;
  cyl: number | null;
  // productoId: number;
  nombreProducto: string;
};

type UpdateStockItem = {
  id: number;
  cantidad: number;
};

// 1. Interfaz extendida para meter los campos extras del Excel sin tocar tu DTO original
interface FilaExcelMontura extends CrearMonturaExcelDto {
  cantidad: number;
  sedeId: number;
}

interface FilaExcelAccesorio extends CrearAccesorioExcelDto {
  cantidad: number;
  sedeId: number;
}

@Injectable()
export class ProductosService {
  constructor(
    //usa data sourcecoregir i repository
    private dataSource: DataSource,
    @InjectRepository(Stock)
    private readonly stockRepository: Repository<Stock>,
    @InjectRepository(Accesorio)
    private readonly accesorioRepository: Repository<Accesorio>,
    @InjectRepository(Lente)
    private readonly lenteRepository: Repository<Lente>,
    @InjectRepository(Montura)
    private readonly monturaRepository: Repository<Montura>,
    private readonly kardexService: KardexService,
  ) {}

  // ========================================================================================================
  // ========================================================================================================
  //                                       📦 SECCIÓN GENERAL / INVENTARIO
  // ========================================================================================================
  // ========================================================================================================

  async obtenerInventarioPorSedes(stockId: number) {
    const base = await this.stockRepository.findOne({
      where: { id: stockId },
      select: ['lenteId', 'sedeId', 'matrix', 'esf', 'cyl'],
    });

    if (!base) throw new NotFoundException({ message: 'Stock no encontrado' });

    const data = await this.stockRepository.find({
      where: {
        lenteId: base.lenteId,
        matrix: base.matrix,
        esf: base.esf !== null ? Number(base.esf) : IsNull(),
        cyl: base.cyl !== null ? Number(base.cyl) : IsNull(),
      },
      relations: {
        sede: true,
        lente: true,
      },
    });

    if (!data.length) return null;

    // Load the pricing records from LentePrecio for this lens across all sedes
    const pricesList = await this.dataSource.getRepository(LentePrecio).find({
      where: { lenteId: base.lenteId },
      select: ['sedeId', 'precio_serie1', 'precio_serie2', 'precio_serie3'],
    });

    const priceMap = new Map<number, { p1: number; p2: number; p3: number }>();
    for (const p of pricesList) {
      priceMap.set(p.sedeId, {
        p1: Number(p.precio_serie1) || 0,
        p2: Number(p.precio_serie2) || 0,
        p3: Number(p.precio_serie3) || 0,
      });
    }

    const basePrices = priceMap.get(base.sedeId) || { p1: 0, p2: 0, p3: 0 };
    const precioCalculado = this.calcularPrecio(
      base.cyl !== null ? Number(base.cyl) : null,
      basePrices.p1,
      basePrices.p2,
      basePrices.p3,
    );

    return {
      precioCalculado,
      sedes: data.map((item) => {
        const itemPrices = priceMap.get(item.sede.id) || {
          p1: 0,
          p2: 0,
          p3: 0,
        };
        return {
          id: item.sede.id,
          nombre: item.sede.nombre,
          unidades: item.cantidad,
          precioCalculado: this.calcularPrecio(
            base.cyl !== null ? Number(base.cyl) : null,
            itemPrices.p1,
            itemPrices.p2,
            itemPrices.p3,
          ),
        };
      }),
    };
  }

  // Actualiza stock de monturas o accesorios por productoId y registra en Kardex
  async actualizarStockProductos(dto: ActualizarStockProductosDto) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const productoRepo = queryRunner.manager.getRepository(Producto);

      // Inicio del día Perú
      const hoy = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Lima',
      }).format(new Date());
      const inicioHoy = new Date(`${hoy}T00:00:00.000-05:00`);

      // Ordenar por productoId para bloquear siempre en el mismo orden (evita deadlocks)
      const items = [...dto.items].sort((a, b) => a.productoId - b.productoId);

      for (const item of items) {
        const producto = await productoRepo.findOne({
          where: { id: item.productoId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!producto) continue;

        const cantidadAnterior = Number(producto.cantidad) || 0;
        const cantidadIngresada = Number(item.cantidad) || 0;

        // Guardar snapshot solo primer conteo
        const primeraVezHoy =
          !producto.fechaInventario ||
          new Date(producto.fechaInventario) < inicioHoy;
        if (primeraVezHoy) {
          producto.stockAntesInventario = cantidadAnterior;
        }

        // Si ya se inventarió hoy, se SUMA lo ingresado (conteo progresivo).
        // Si es el primer conteo del día, se toma el valor ingresado.
        const nuevaCantidad = primeraVezHoy
          ? cantidadIngresada
          : cantidadAnterior + cantidadIngresada;

        producto.cantidad = nuevaCantidad;
        producto.updatedAt = new Date();
        producto.fechaInventario = new Date();

        await productoRepo.save(producto);

        if (cantidadAnterior !== nuevaCantidad) {
          await this.kardexService.registrarMovimiento(queryRunner.manager, {
            sedeId: producto.sedeId,
            tipoProducto: producto.tipo as TipoProducto,
            productoId: producto.id,
            origenEvento: OrigenEventoKardex.INVENTARIO_MANUAL,
            cantidadAnterior,
            cantidadMovimiento: nuevaCantidad - cantidadAnterior,
          });
        }
      }

      await queryRunner.commitTransaction();

      return {
        ok: true,
        count: dto.items.length,
        message: 'Stock actualizado correctamente',
      };
    } catch (error: any) {
      await queryRunner.rollbackTransaction();
      throw new BadRequestException({
        message: 'Error al actualizar stock: ' + error.message,
      });
    } finally {
      await queryRunner.release();
    }
  }

  // [RN-004] Retorna productos activos con stock > 0 no actualizados en el día (corte 00:00 UTC-5 Perú)
  async obtenerProductosNoActualizados(idSede: number, tipoProducto: string) {
    const hoy = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Lima',
    }).format(new Date());
    const inicioHoy = new Date(`${hoy}T00:00:00.000-05:00`);
    console.log(inicioHoy, ' ""----------');
    const productos = await this.dataSource.getRepository(Producto).find({
      where: {
        sedeId: Number(idSede),
        tipo: tipoProducto,
        activo: true,
        cantidad: MoreThan(0),
        fechaInventario: Or(IsNull(), LessThan(inicioHoy)),
      },
      relations: ['montura', 'accesorio'],
      order: {
        updatedAt: 'ASC',
      },
    });
    return productos;
  }
  // Funcion para reporte de inventario (para accesorio o montura)
  async obtenerReporteInventario(idSede: number, tipoProducto: string) {
    const hoy = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Lima',
    }).format(new Date());

    const inicioHoy = new Date(`${hoy}T00:00:00.000-05:00`);
    const inicioManana = new Date(inicioHoy);
    inicioManana.setDate(inicioManana.getDate() + 1);

    const productos = await this.dataSource.getRepository(Producto).find({
      where: {
        sedeId: Number(idSede),
        tipo: tipoProducto,
        activo: true,
        // cantidad: MoreThan(0),
      },
      relations: ['montura', 'accesorio'],
      order: {
        updatedAt: 'ASC',
      },
    });

    return productos.map((producto) => {
      const fecha = producto.fechaInventario;

      const inventariadoHoy =
        fecha != null &&
        new Date(fecha) >= inicioHoy &&
        new Date(fecha) < inicioManana;

      const esMontura = tipoProducto.toLowerCase() === 'montura';
      const stockInicial = inventariadoHoy ? producto.stockAntesInventario : null;

      return {
        sedeId: producto.sedeId,
        productoId: producto.id,
        tipo: producto.tipo,

        // Datos comunes
        stock: producto.cantidad,
        stockInicial,
        diferencia:
          stockInicial != null
            ? Number(producto.cantidad) - Number(stockInicial)
            : null,
        fechaInventario: producto.fechaInventario,
        estadoInventario: inventariadoHoy
          ? EstadoInventario.INVENTARIADO
          : EstadoInventario.PENDIENTE,

        // Datos de montura o accesorio
        monturaId: producto.monturaId,
        accesorioId: producto.accesorioId,

        nombre: esMontura
          ? (producto.montura?.marca ?? '')
          : (producto.accesorio?.nombre ?? ''),

        codigo: esMontura
          ? (producto.montura?.codigo ?? '')
          : (producto.accesorio?.codigoAccesorio ?? ''),

        material: esMontura ? (producto.montura?.material ?? '') : '',
        talla: esMontura ? (producto.montura?.talla ?? '') : '',

        color: esMontura
          ? (producto.montura?.color ?? '')
          : (producto.accesorio?.color ?? ''),

        clasificacion: esMontura
          ? (producto.montura?.clasificacion ?? '')
          : (producto.accesorio?.clasificacion ?? ''),
      };
    });
  }

  remove(id: number) {
    return `This action removes a #${id} producto`;
  }

  /**
   * Consulta el inventario de una graduación específica
   * y devuelve el stock y precio asociados en cada sede.
   */
  private obtenerSeriePorCilindro(cyl: number | null): number {
    // Caso de que sea neutro
    if (cyl === null) return 1;

    const abs = Math.abs(cyl);
    return Math.min(3, Math.ceil(abs / 2));
  }

  private calcularPrecio(
    cyl: number | null,
    precio1: number,
    precio2: number,
    precio3: number,
  ): number {
    const serie = this.obtenerSeriePorCilindro(cyl);
    const precios = [precio1, precio2, precio3];

    return Number(precios[serie - 1]);
  }

  // ========================================================================================================
  // ========================================================================================================
  //                                           👓 SECCIÓN LENTES
  // ========================================================================================================
  // ========================================================================================================

  async crearLente(crearLenteDto: CrearLenteDto) {
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();

    try {
      // ✅ 2️ LENTE
      const lente = qr.manager.create(Lente, {
        marca: crearLenteDto.marca,
        material: crearLenteDto.material,
        clasificacion: crearLenteDto.clasificacion,
        imagenUrl: crearLenteDto.imagenUrl,
      });
      await qr.manager.save(lente);

      // ✅ 3️ SEDES
      const sedes = await qr.manager.find(Sede);

      // ✅ 4️ STOCK (SEMILLA)
      const stockRepo = qr.manager.getRepository(Stock);
      const bulk: Partial<Stock>[] = [];

      for (const sede of sedes) {
        bulk.push(...buildStockSeed(lente.id, sede.id));
      }

      for (let i = 0; i < bulk.length; i += CHUNK_SIZE) {
        const chunk = bulk.slice(i, i + CHUNK_SIZE);
        await stockRepo.insert(chunk);
      }

      // ✅ 5️ LENTE PRECIOS
      const precioRepo = qr.manager.getRepository(LentePrecio);
      const preciosBulk: LentePrecio[] = [];

      for (const sede of sedes) {
        const isTargetSede = sede.id === crearLenteDto.sedeId;
        preciosBulk.push(
          precioRepo.create({
            lenteId: lente.id,
            sedeId: sede.id,
            kitId: isTargetSede ? crearLenteDto.kitId : null,
            precio_serie1: isTargetSede ? crearLenteDto.precio_serie1 : 0,
            precio_serie2: isTargetSede ? crearLenteDto.precio_serie2 : 0,
            precio_serie3: isTargetSede ? crearLenteDto.precio_serie3 : 0,
          }),
        );
      }
      await precioRepo.save(preciosBulk);

      await qr.commitTransaction();
      return { lente };
    } catch (e) {
      await qr.rollbackTransaction();
      throw e;
    } finally {
      await qr.release();
    }
  }

  async getLenses(sedeId?: number) {
    const sedeIdFinal = sedeId;

    // Query 1: todos los lentes activos con precios de esa sede y nombre de kit
    const lentesRaw = await this.lenteRepository
      .createQueryBuilder('lente')
      .leftJoin(
        LentePrecio,
        'lp',
        'lp.lenteId = lente.id AND lp.sedeId = :sedeId',
        { sedeId: sedeIdFinal },
      )
      .leftJoin('lp.kit', 'kit')
      .select([
        'lente.id AS id',
        'lp.kitId AS "kitId"',
        'kit.nombre AS "nombreKit"',
        'lente.marca AS marca',
        'lente.material AS material',
        'lente.clasificacion AS clasificacion',
        'lente.imagenUrl AS "imagenUrl"',
        'lente.activo AS activo',
        'lente.createdAt AS "createdAt"',
        'lp.precio_serie1 AS precio_serie1',
        'lp.precio_serie2 AS precio_serie2',
        'lp.precio_serie3 AS precio_serie3',
      ])
      .where('lente.activo = :activo', { activo: true })
      .getRawMany();

    // Query 2: total vendido por lenteId en esa sede (via stock → venta_productos)
    const ventasRaw: any[] = await this.dataSource.query(
      `SELECT s."lenteId", COALESCE(SUM(vp.cantidad), 0)::int AS "totalVendido"
       FROM stock s
       LEFT JOIN venta_productos vp ON vp."stockId" = s.id
       WHERE s."sedeId" = $1
       GROUP BY s."lenteId"`,
      [sedeIdFinal],
    );

    const ventasMap = new Map<number, number>(
      ventasRaw.map((v) => [Number(v.lenteId), Number(v.totalVendido)]),
    );

    return lentesRaw
      .map((item) => ({
        id: item.id,
        kitId: item.kitId,
        nombreKit: item.nombreKit,
        marca: item.marca,
        material: item.material,
        clasificacion: item.clasificacion,
        imagenUrl: item.imagenUrl,
        activo: item.activo,
        createdAt: item.createdAt,
        precio_serie1: item.precio_serie1 ? Number(item.precio_serie1) : 0,
        precio_serie2: item.precio_serie2 ? Number(item.precio_serie2) : 0,
        precio_serie3: item.precio_serie3 ? Number(item.precio_serie3) : 0,
        totalVendido: ventasMap.get(Number(item.id)) ?? 0,
      }))
      .sort((a, b) => b.totalVendido - a.totalVendido);
  }

  async actualizarLente(id: number, dto: UpdateLenteDto) {
    try {
      const lente = await this.lenteRepository.findOne({
        where: { id },
      });

      if (!lente) {
        throw new NotFoundException({ message: 'Lente no encontrado' });
      }

      const {
        sedeId,
        precio_serie1,
        precio_serie2,
        precio_serie3,
        kitId,
        ...restDto
      } = dto;

      // Actualizo tabla Lente_Precio
      const lpRepo = this.dataSource.getRepository(LentePrecio);
      let lp = await lpRepo.findOne({
        where: { lenteId: id, sedeId },
      });

      if (!lp) {
        throw new NotFoundException({
          message: 'Registro de precio/kit no encontrado para esta sede',
        });
      }

      console.log('kit id destructurado -----> ', kitId);

      const updateData: any = {};
      if (precio_serie1 !== undefined) updateData.precio_serie1 = precio_serie1;
      if (precio_serie2 !== undefined) updateData.precio_serie2 = precio_serie2;
      if (precio_serie3 !== undefined) updateData.precio_serie3 = precio_serie3;
      if (kitId !== undefined) updateData.kitId = kitId;

      if (Object.keys(updateData).length > 0) {
        lpRepo.merge(lp, updateData);
        await lpRepo.save(lp);
      }

      // Actualizamos tabla lente
      const updatedLente = this.lenteRepository.merge(lente, restDto);
      await this.lenteRepository.save(updatedLente);

      return {
        message: 'Lente actualizado correctamente',
        data: {
          ...updatedLente,
          precio_serie1: lp ? Number(lp.precio_serie1) : 0,
          precio_serie2: lp ? Number(lp.precio_serie2) : 0,
          precio_serie3: lp ? Number(lp.precio_serie3) : 0,
        },
      };
    } catch (error: any) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      throw new BadRequestException({
        message: 'Error al actualizar el lente: ' + error.message,
      });
    }
  }

  async eliminarLente(id: number) {
    try {
      const lente = await this.lenteRepository.findOne({
        where: { id },
      });

      if (!lente) {
        throw new NotFoundException({ message: 'Lente no encontrado' });
      }

      lente.activo = false;
      await this.lenteRepository.save(lente);

      return { message: 'Lente eliminado/desactivado correctamente' };
    } catch (error: any) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      throw new BadRequestException({
        message: 'Error al desactivar el lente: ' + error.message,
      });
    }
  }

  async buscarLente(
    sedeId: number,
    busqueda?: string,
    limite = 50,
    desplazamiento = 0,
  ) {
    const query = this.lenteRepository
      .createQueryBuilder('lente')
      .leftJoin(
        LentePrecio,
        'lp',
        'lp.lenteId = lente.id AND lp.sedeId = :sedeId',
        { sedeId },
      )
      .select([
        'lente.id AS id',
        'lente.marca AS marca',
        'lente.material AS material',
        'lente.clasificacion AS clasificacion',
        'lente.imagenUrl AS "imagenUrl"',
        'lente.activo AS activo',
        'lp.precio_serie1 AS precio_serie1',
        'lp.precio_serie2 AS precio_serie2',
        'lp.precio_serie3 AS precio_serie3',
      ]);

    if (busqueda) {
      query.where(
        'lente.marca ILIKE :busqueda OR lente.material ILIKE :busqueda',
        {
          busqueda: `%${busqueda}%`,
        },
      );
    }

    const [lentesRaw, total] = await Promise.all([
      query
        .orderBy('lente.marca', 'ASC')
        .take(limite)
        .skip(desplazamiento)
        .getRawMany(),
      query.getCount(),
    ]);

    const lentes = lentesRaw.map((raw) => ({
      id: raw.id,
      marca: raw.marca,
      material: raw.material,
      clasificacion: raw.clasificacion,
      imagenUrl: raw.imagenUrl,
      activo: raw.activo,
      precio_serie1: raw.precio_serie1 ? Number(raw.precio_serie1) : 0,
      precio_serie2: raw.precio_serie2 ? Number(raw.precio_serie2) : 0,
      precio_serie3: raw.precio_serie3 ? Number(raw.precio_serie3) : 0,
    }));

    return { total, lentes };
  }

  async getStockForLenteAndSede(lenteId: number, sedeId: number) {
    //Verifico que el lente exista y ademas obtengo el productoID del mismo
    const lente = await this.lenteRepository.findOne({
      where: { id: lenteId },
    });

    if (!lente) {
      throw new NotFoundException({ message: 'Lente no encontrado' });
    }

    // Obtengo data para generar mi matriz
    const rows: (Stock & { esf: number | null; cyl: number | null })[] =
      await this.dataSource.getRepository(Stock).find({
        where: { lenteId, sedeId },
        order: { matrix: 'ASC', row: 'ASC', col: 'ASC' },
        select: ['id', 'matrix', 'row', 'col', 'cantidad', 'esf', 'cyl'],
      });

    const result: Record<'NEGATIVO' | 'POSITIVO', StockCell[][]> = {
      NEGATIVO: [],
      POSITIVO: [],
    };

    for (const cell of rows) {
      const matrix = result[cell.matrix];
      if (!matrix[cell.row]) matrix[cell.row] = [];
      matrix[cell.row][cell.col] = {
        id: cell.id,
        cantidad: cell.cantidad,
        esf: cell.esf,
        cyl: cell.cyl,
        // productoId: lente.productoId,
        nombreProducto: lente.marca,
      };
    }

    return result;
  }

  /**
   * Actualiza varias celdas de stock de lentes de manera eficiente
   */
  async updateLensStock(items: UpdateStockItem[]) {
    if (items.length === 0) return { success: true, updated: 0 };

    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();

    try {
      const ids = items.map((i) => i.id);
      const currentStocks = await qr.manager.getRepository(Stock).find({
        where: { id: In(ids) },
      });

      const cases = items
        .map((i) => `WHEN id = ${i.id} THEN ${i.cantidad}`)
        .join(' ');

      await qr.query(`
        UPDATE stock
        SET cantidad = CASE
          ${cases}
        END
        WHERE id IN (${ids.join(',')});
      `);

      for (const item of items) {
        const stockActual = currentStocks.find((s) => s.id === item.id);
        if (stockActual) {
          const cantidadAnterior = stockActual.cantidad;
          const cantidadMovimiento = item.cantidad - cantidadAnterior;
          if (cantidadMovimiento !== 0) {
            // Kardex: Registro de movimiento
            await this.kardexService.registrarMovimiento(qr.manager, {
              sedeId: stockActual.sedeId,
              tipoProducto: TipoProducto.LENTE,
              stockId: stockActual.id,
              origenEvento: OrigenEventoKardex.AJUSTE_MANUAL_MATRIZ,
              cantidadAnterior,
              cantidadMovimiento,
            });
          }
        }
      }

      await qr.commitTransaction();
      return { success: true, updated: items.length };
    } catch (err) {
      await qr.rollbackTransaction();
      throw err;
    } finally {
      await qr.release();
    }
  }

  // ========================================================================================================
  // ========================================================================================================
  //                                           🕶️ SECCIÓN MONTURAS
  // ========================================================================================================
  // ========================================================================================================

  // ✅  METODO REVISADO CON TODOS SUS SUS DTOS Y ENTITIES
  async crearMontura(datosParaCrearMonturaDto: DatosParaCrearMonturaDto) {
    return this.dataSource.transaction(async (manager) => {
      // 1. Crear el registro único en el catálogo de monturas
      const montura = await manager.save(
        manager.create(Montura, {
          codigo: datosParaCrearMonturaDto.codigo,
          codigoMontura: datosParaCrearMonturaDto.codigoMontura,
          marca: datosParaCrearMonturaDto.marca,
          material: datosParaCrearMonturaDto.material,
          talla: datosParaCrearMonturaDto.talla,
          color: datosParaCrearMonturaDto.color,
          formaFacial: datosParaCrearMonturaDto.formaFacial,
          sexo: datosParaCrearMonturaDto.sexo,
          clasificacion: datosParaCrearMonturaDto.clasificacion ?? '',
          imagenUrl: datosParaCrearMonturaDto.imagenUrl,
        }),
      );

      // 2. Inicializar stock en todas las sedes (cantidad 0, con los precios base)
      const sedes = await manager.find(Sede);

      const productosParaGuardar = sedes.map((sede) =>
        manager.create(Producto, {
          nombre: datosParaCrearMonturaDto.marca,
          tipo: TipoProducto.MONTURA,
          cantidad:
            sede.id === datosParaCrearMonturaDto.sedeId
              ? Number(datosParaCrearMonturaDto.cantidad) || 0
              : 0,
          sedeId: sede.id,
          ubicacion: '',
          precioCompra: datosParaCrearMonturaDto.precioCompra,
          precioVenta: datosParaCrearMonturaDto.precioVenta,
          monturaId: montura.id,
        }),
      );

      const productosGuardados = await manager.save(
        Producto,
        productosParaGuardar,
      );

      for (const prodSaved of productosGuardados) {
        if (prodSaved.cantidad > 0) {
          // Kardex: Registro de movimiento
          await this.kardexService.registrarMovimiento(manager, {
            sedeId: prodSaved.sedeId,
            tipoProducto: TipoProducto.MONTURA,
            productoId: prodSaved.id,
            origenEvento: OrigenEventoKardex.CREACION_INICIAL,
            cantidadAnterior: 0,
            cantidadMovimiento: prodSaved.cantidad,
          });
        }
      }

      return {
        montura: {
          ...montura,
          precioCompra: datosParaCrearMonturaDto.precioCompra,
          precioVenta: datosParaCrearMonturaDto.precioVenta,
        },
        sedesInicializadas: sedes.length,
      };
    });
  }

  private mapProductoAMontura(p: Producto) {
    const hoy = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Lima',
    }).format(new Date());
    const inicioHoy = new Date(`${hoy}T00:00:00.000-05:00`);
    const inventariadoHoy =
      p.fechaInventario != null && new Date(p.fechaInventario) >= inicioHoy;

    return {
      id: p.id,
      monturaId: p.montura?.id || p.monturaId,
      codigo: p.montura.codigo,
      codigoMontura: p.montura.codigoMontura,
      precioCompra: Number(p.precioCompra),
      precioVenta: Number(p.precioVenta),
      marca: p.montura.marca,
      material: p.montura.material,
      talla: p.montura.talla,
      color: p.montura.color,
      formaFacial: p.montura.formaFacial,
      sexo: p.montura.sexo,
      clasificacion: p.montura.clasificacion,
      imagenUrl: p.montura.imagenUrl,
      createdAt: p.montura.createdAt,
      producto: {
        id: p.id,
        sedeId: p.sedeId,
        cantidad: p.cantidad,
        stockAntesInventario: inventariadoHoy
          ? p.stockAntesInventario
          : p.cantidad,
        ubicacion: p.ubicacion,
        activo: p.activo,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      },
    };
  }

  async obtenerMonturas(sedeId: number) {
    const productos = await this.dataSource
      .getRepository(Producto)
      .createQueryBuilder('producto')
      .innerJoinAndSelect('producto.montura', 'montura')
      .innerJoinAndSelect('producto.sede', 'sede')
      .where('producto.sedeId = :sedeId', { sedeId })
      .andWhere('producto.activo = :activo', { activo: true })
      .andWhere('producto.tipo = :tipo', { tipo: TipoProducto.MONTURA })
      .andWhere('producto.cantidad > 0')
      .orderBy('producto.createdAt', 'DESC')
      .getMany();

    return productos.map((p) => this.mapProductoAMontura(p));
  }

  async buscarMontura(
    sedeId: number,
    busqueda?: string,
    limite = 50,
    desplazamiento = 0,
  ) {
    const queryBuilder = this.dataSource
      .getRepository(Producto)
      .createQueryBuilder('producto')
      .innerJoinAndSelect('producto.montura', 'montura')
      .where('producto.sedeId = :sedeId', { sedeId })
      .andWhere('producto.activo = :activo', { activo: true })
      .andWhere('producto.tipo = :tipo', { tipo: TipoProducto.MONTURA });

    if (busqueda) {
      const termino = busqueda.trim();
      const esNumero = !isNaN(Number(termino)) && /^\d+$/.test(termino);

      if (esNumero) {
        queryBuilder.andWhere(
          '(montura.id = :idExacto OR montura.codigo = :codigoExacto OR montura.codigoMontura = :codigoExacto)',
          { idExacto: Number(termino), codigoExacto: termino },
        );
      } else {
        queryBuilder.andWhere(
          '(montura.codigo ILIKE :busqueda OR montura.codigoMontura ILIKE :busqueda OR montura.marca ILIKE :busqueda OR montura.material ILIKE :busqueda)',
          { busqueda: `%${termino}%` },
        );
      }
    }

    const [productos, total] = await queryBuilder
      .orderBy('producto.createdAt', 'DESC')
      .take(limite)
      .skip(desplazamiento)
      .getManyAndCount();

    return {
      total,
      monturas: productos.map((p) => this.mapProductoAMontura(p)),
    };
  }

  async obtenerMonturaPorId(id: number) {
    const producto = await this.dataSource.getRepository(Producto).findOne({
      where: { id },
      relations: ['montura'],
    });

    if (!producto) {
      throw new NotFoundException({ message: 'Montura no encontrada' });
    }

    return this.mapProductoAMontura(producto);
  }

  // Busqueda que usa el front para los inventarios de MONTURA y ACCESORIO
  async obtenerMonturaPorBusqueda(busqueda: string, sedeId: number) {
    const termino = busqueda?.trim() || '';

    const queryBuilder = this.dataSource
      .getRepository(Montura)
      .createQueryBuilder('montura')
      .innerJoinAndSelect(
        'montura.productos',
        'producto',
        'producto.sedeId = :sedeId AND producto.activo = :activo AND producto.tipo = :tipo',
        {
          sedeId,
          activo: true,
          tipo: TipoProducto.MONTURA,
        },
      );

    const esNumero = !isNaN(Number(termino)) && termino !== '';

    if (esNumero) {
      queryBuilder.andWhere(
        '(montura.id = :idExacto OR montura.codigo = :codigoExacto OR montura.codigoMontura = :codigoExacto)',
        {
          idExacto: Number(termino),
          codigoExacto: termino,
        },
      );
    } else {
      queryBuilder.andWhere(
        '(montura.codigo ILIKE :busqueda OR montura.codigoMontura ILIKE :busqueda OR montura.marca ILIKE :busqueda OR montura.material ILIKE :busqueda)',
        { busqueda: `%${termino}%` },
      );
    }

    const montura = await queryBuilder.getOne();

    if (!montura || !montura.productos || montura.productos.length === 0) {
      throw new NotFoundException({
        message: `No se encontró montura para "${termino}" en esta sede`,
      });
    }

    const producto = montura.productos[0];

    // Retorna segun lo que espera el frontend
    return {
      montura: {
        id: montura.id,
        codigo: montura.codigo,
        codigoQr: montura.codigoMontura,
        productoId: producto.id,
        precio: Number(producto.precioVenta),
        marca: montura.marca,
        imagenUrl: montura.imagenUrl || null,
      },
      stock: {
        id: producto.id,
        cantidad: producto.cantidad,
        stockAntesInventario: producto.stockAntesInventario,
        ubicacion: producto.ubicacion || '',
        updateAt: producto.updatedAt
          ? producto.updatedAt.toISOString()
          : new Date().toISOString(),
      },
    };
  }

  async actualizarMontura(id: number, updateMonturaDto: UpdateMonturaDto) {
    try {
      await this.dataSource.transaction(async (manager) => {
        const monturaRepo = manager.getRepository(Montura);
        const productoRepo = manager.getRepository(Producto);

        const producto = await productoRepo.findOne({
          where: { id },
          relations: ['montura'],
        });

        if (!producto) {
          throw new NotFoundException({ message: 'Producto no encontrado' });
        }

        const {
          ubicacion,
          cantidad,
          productoId,
          precioCompra,
          precioVenta,
          ...datosMontura
        } = updateMonturaDto;

        try {
          await monturaRepo.update(producto.montura.id, datosMontura);
          await productoRepo.update(id, {
            cantidad,
            ubicacion,
            precioCompra,
            precioVenta,
          });
        } catch (error: any) {
          throw new BadRequestException({
            message: 'Error al actualizar la montura: ' + error.message,
          });
        }
      });

      return { message: 'Montura actualizada correctamente' };
    } catch (error: any) {
      if (
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      )
        throw error;
      throw new InternalServerErrorException({
        message:
          'Ocurrió un error inesperado al actualizar la montura: ' +
          error.message,
      });
    }
  }

  async eliminarMontura(id: number) {
    try {
      const producto = await this.dataSource.getRepository(Producto).findOne({
        where: { id },
      });

      if (!producto) {
        throw new NotFoundException({ message: 'Producto no encontrado' });
      }

      await this.dataSource
        .getRepository(Producto)
        .update(id, { activo: false });

      return { message: 'Montura eliminada correctamente' };
    } catch (error: any) {
      if (error instanceof NotFoundException) throw error;
      throw new InternalServerErrorException({
        message: 'Error al eliminar la montura: ' + error.message,
      });
    }
  }

  async insertarMonturasExcel(file: Express.Multer.File) {
    const workbook = new ExcelJS.Workbook();
    const excelBuffer: any = Buffer.from(file.buffer);
    await workbook.xlsx.load(excelBuffer);
    const worksheet = workbook.worksheets[0];

    const noValidarOtrosHeaders = false;
    const errores = validarExcelInsercion(
      worksheet,
      crearMonturasExcelSchema,
      noValidarOtrosHeaders,
    );
    if (errores.length > 0) {
      throw new BadRequestException({
        message: `Excel inválido:\n${errores.join('\n')}`,
      });
    }

    const headerRow = worksheet.getRow(1);
    const values = headerRow.values as ExcelJS.CellValue[];
    const headersExcel = values
      .slice(1)
      .map((value) => String(value ?? '').trim());

    const rows: FilaExcelMontura[] = [];
    let targetSedeId: number | null = null;

    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return; // Saltar cabecera

      const getByHeader = (headerName: string) => {
        const index = headersExcel.indexOf(headerName);
        if (index === -1) return null;
        return row.getCell(index + 1).value;
      };

      const rowSedeId = Number(getByHeader(HEADERS_MONTURA_EXCEL.SEDE) || 0);

      if (targetSedeId === null) targetSedeId = rowSedeId;

      if (rowSedeId !== targetSedeId) {
        throw new BadRequestException({
          message:
            'Excel inválido: Todas las filas del Excel deben pertenecer a la misma sede destino.',
        });
      }

      rows.push({
        codigo: String(getByHeader(HEADERS_MONTURA_EXCEL.CODIGO)),
        codigoMontura: String(
          getByHeader(HEADERS_MONTURA_EXCEL.CODIGO_MONTURA),
        ),
        precioCompra: Number(getByHeader(HEADERS_MONTURA_EXCEL.PRECIO_COMPRA)),
        precioVenta: Number(getByHeader(HEADERS_MONTURA_EXCEL.PRECIO_VENTA)),
        marca: String(getByHeader(HEADERS_MONTURA_EXCEL.MARCA)),
        material: String(getByHeader(HEADERS_MONTURA_EXCEL.MATERIAL)),
        talla: String(getByHeader(HEADERS_MONTURA_EXCEL.TALLA)),
        color: String(getByHeader(HEADERS_MONTURA_EXCEL.COLOR)),
        formaFacial: String(
          getByHeader(HEADERS_MONTURA_EXCEL.FORMA_FACIAL) ?? '',
        ) as FormaFacial,
        sexo: String(
          getByHeader(HEADERS_MONTURA_EXCEL.SEXO) ?? '',
        ) as SexoMontura,
        clasificacion: String(
          getByHeader(HEADERS_MONTURA_EXCEL.CLASIFICACION) ?? '',
        ) as ClasificacionMonturas,
        cantidad: Number(getByHeader(HEADERS_MONTURA_EXCEL.CANTIDAD) || 0),
        sedeId: rowSedeId,
      });
    });

    return this.insertarMonturasMasivo(rows);
  }

  /* Inserta monturas de forma masiva para excel */
  private async insertarMonturasMasivo(rows: FilaExcelMontura[]) {
    if (rows.length === 0) {
      throw new BadRequestException({
        message: 'Excel inválido: no hay filas para procesar',
      });
    }

    return this.dataSource.transaction(async (manager) => {
      const allSedes = await manager.find(Sede);

      // 3. Crear una Montura nueva por cada fila
      const monturasCreadas = await manager.save(
        Montura,
        rows.map((r) =>
          manager.create(Montura, {
            codigo: r.codigo,
            codigoMontura: r.codigoMontura,
            marca: r.marca,
            material: r.material,
            talla: r.talla,
            color: r.color,
            formaFacial: r.formaFacial,
            sexo: r.sexo,
            clasificacion: r.clasificacion,
          }),
        ),
      );

      // Crear Productos para todas las sedes con CANTIDAD 0 PARA OTROS  Y SOLO CANTIDAD REAL PARA LA SEDE QUE VIENE
      // COMO PARAMETRO
      const productosParaGuardar: Producto[] = [];

      for (let i = 0; i < monturasCreadas.length; i++) {
        const montura = monturasCreadas[i];
        const r = rows[i];

        for (const sede of allSedes) {
          productosParaGuardar.push(
            manager.create(Producto, {
              nombre: r.marca,
              tipo: TipoProducto.MONTURA,
              sedeId: sede.id,
              cantidad: sede.id === r.sedeId ? r.cantidad : 0,
              ubicacion: '',
              precioCompra: r.precioCompra,
              precioVenta: r.precioVenta,
              monturaId: montura.id,
            }),
          );
        }
      }

      // Guardado por lotes (chunking) de 200 en 200 para evitar exceder el límite de parámetros de PostgreSQL
      const CHUNK_SIZE = 200;
      const productosGuardados: Producto[] = [];

      for (let i = 0; i < productosParaGuardar.length; i += CHUNK_SIZE) {
        const chunk = productosParaGuardar.slice(i, i + CHUNK_SIZE);
        const guardados = await manager.save(Producto, chunk);
        productosGuardados.push(...guardados);
      }

      const kardexParaGuardar: Kardex[] = [];
      for (const prodSaved of productosGuardados) {
        if (prodSaved.cantidad > 0) {
          kardexParaGuardar.push(
            manager.create(Kardex, {
              sedeId: prodSaved.sedeId,
              tipoProducto: TipoProducto.MONTURA,
              productoId: prodSaved.id,
              origenEvento: OrigenEventoKardex.CARGA_EXCEL,
              cantidadAnterior: 0,
              cantidadMovimiento: prodSaved.cantidad,
              cantidadFinal: prodSaved.cantidad,
            }),
          );
        }
      }

      for (let i = 0; i < kardexParaGuardar.length; i += CHUNK_SIZE) {
        const chunk = kardexParaGuardar.slice(i, i + CHUNK_SIZE);
        await manager.save(Kardex, chunk);
      }

      return {
        ok: true,
        monturas: monturasCreadas.length,
        total: rows.length,
      };
    });
  }

  async obtenerMonturasExcel(sedeId: number) {
    return this.dataSource
      .getRepository(Producto)
      .createQueryBuilder('producto')
      .innerJoin('producto.montura', 'montura')
      .innerJoin('producto.sede', 'sede')
      .where('producto.sedeId = :sedeId', { sedeId })
      .andWhere('producto.activo = :activo', { activo: true })
      .andWhere('producto.tipo = :tipo', { tipo: TipoProducto.MONTURA })
      .select([
        `producto.id AS "${HEADERS_MONTURA_EXCEL.PRODUCTO_ID}"`,
        `montura.codigo AS "${HEADERS_MONTURA_EXCEL.CODIGO}"`,
        `montura.codigoMontura AS "${HEADERS_MONTURA_EXCEL.CODIGO_MONTURA}"`,
        `producto.precioCompra AS "${HEADERS_MONTURA_EXCEL.PRECIO_COMPRA}"`,
        `producto.precioVenta AS "${HEADERS_MONTURA_EXCEL.PRECIO_VENTA}"`,
        `montura.marca AS "${HEADERS_MONTURA_EXCEL.MARCA}"`,
        `montura.material AS "${HEADERS_MONTURA_EXCEL.MATERIAL}"`,
        `montura.talla AS "${HEADERS_MONTURA_EXCEL.TALLA}"`,
        `montura.color AS "${HEADERS_MONTURA_EXCEL.COLOR}"`,
        `montura.formaFacial AS "${HEADERS_MONTURA_EXCEL.FORMA_FACIAL}"`,
        `montura.sexo AS "${HEADERS_MONTURA_EXCEL.SEXO}"`,
        `montura.clasificacion AS "${HEADERS_MONTURA_EXCEL.CLASIFICACION}"`,
        `producto.cantidad AS "${HEADERS_MONTURA_EXCEL.CANTIDAD}"`,
        `producto.tipo AS "${HEADERS_MONTURA_EXCEL.TIPO}"`,
        `sede.id AS "${HEADERS_MONTURA_EXCEL.SEDE}"`,
      ])
      .orderBy('producto.createdAt', 'DESC')
      .getRawMany();
  }

  /* Edita monturas de forma masiva para excel */
  async editarMonturasExcel(file: Express.Multer.File) {
    const workbook = new ExcelJS.Workbook();
    const excelBuffer: any = Buffer.from(file.buffer);
    await workbook.xlsx.load(excelBuffer);
    const worksheet = workbook.worksheets[0];
    // Valida campos vacios, tipo de dato, etc  en excel
    // Le pongo false para que al editar no valide que hay campos demas en el excel como nombre, etc ...
    const noValidarOtrosHeaders = false;
    const errores = validarExcelInsercion(
      worksheet,
      editarMonturasExcelSchema,
      noValidarOtrosHeaders,
    );

    if (errores.length > 0) {
      throw new BadRequestException({
        message: `Excel inválido:\n${errores.join('\n')}`,
      });
    }

    const headerRow = worksheet.getRow(1);

    const values = headerRow.values as ExcelJS.CellValue[];

    const headersExcel = values
      .slice(1)
      .map((value) => String(value ?? '').trim());

    const rows: FilaExcelEditarMontura[] = [];

    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;

      const getByHeader = (headerName: string) => {
        const index = headersExcel.indexOf(headerName);
        if (index === -1) return null;
        return row.getCell(index + 1).value;
      };

      rows.push({
        productoId: Number(getByHeader(HEADERS_MONTURA_EXCEL.PRODUCTO_ID)),
        codigo: String(getByHeader(HEADERS_MONTURA_EXCEL.CODIGO) || ''),
        codigoMontura: String(
          getByHeader(HEADERS_MONTURA_EXCEL.CODIGO_MONTURA) || '',
        ),
        precioCompra: Number(
          getByHeader(HEADERS_MONTURA_EXCEL.PRECIO_COMPRA) || 0,
        ),
        precioVenta: Number(
          getByHeader(HEADERS_MONTURA_EXCEL.PRECIO_VENTA) || 0,
        ),
        marca: String(getByHeader(HEADERS_MONTURA_EXCEL.MARCA) || ''),
        material: String(getByHeader(HEADERS_MONTURA_EXCEL.MATERIAL) || ''),
        talla: String(getByHeader(HEADERS_MONTURA_EXCEL.TALLA) || ''),
        color: String(getByHeader(HEADERS_MONTURA_EXCEL.COLOR) || ''),
        formaFacial: String(
          getByHeader(HEADERS_MONTURA_EXCEL.FORMA_FACIAL) || '',
        ),
        sexo: String(getByHeader(HEADERS_MONTURA_EXCEL.SEXO) || ''),
        clasificacion: String(
          getByHeader(HEADERS_MONTURA_EXCEL.CLASIFICACION) || '',
        ),
        cantidad: Number(getByHeader(HEADERS_MONTURA_EXCEL.CANTIDAD) || 0),
      });
    });

    return this.actualizarStockMasivo(rows);
  }

  private async actualizarStockMasivo(rows: FilaExcelEditarMontura[]) {
    return this.dataSource.transaction(async (manager) => {
      if (rows.length === 0) {
        throw new BadRequestException({
          message: 'No existen filas para actualizar',
        });
      }

      // =========================
      // =========================
      // IDS ÚNICOS
      // =========================
      const productoIds = [...new Set(rows.map((r) => r.productoId))];

      // =========================
      // VALIDAR EXITENCIA DE PRODUCTOS
      // ===============================
      const productosDB = await manager.find(Producto, {
        where: { id: In(productoIds), tipo: TipoProducto.MONTURA },
        select: ['id', 'sedeId', 'tipo', 'cantidad'],
      });

      const productoMap = new Map(productosDB.map((p) => [p.id, p]));

      const productosFaltantes = productoIds.filter(
        (id) => !productoMap.has(id),
      );

      if (productosFaltantes.length > 0) {
        throw new BadRequestException({
          message: `Los siguientes PRODUCTOS no existen: ${productosFaltantes.join(', ')}`,
        });
      }

      for (const r of rows) {
        const prod = productoMap.get(r.productoId);
        if (prod) {
          const cantidadAnterior = prod.cantidad;
          const cantidadMovimiento = r.cantidad - cantidadAnterior;
          if (cantidadMovimiento !== 0) {
            // Kardex: Registro de movimiento
            await this.kardexService.registrarMovimiento(manager, {
              sedeId: prod.sedeId,
              tipoProducto: prod.tipo as TipoProducto,
              productoId: prod.id,
              origenEvento: OrigenEventoKardex.EDICION_EXCEL,
              cantidadAnterior,
              cantidadMovimiento,
            });
          }
        }
      }

      // =========================
      // 1. UPDATE STOCK Y PRECIOS (PRODUCTOS)
      // =========================
      const productoIdsArr = rows.map((r) => r.productoId);
      const cantidadesArr = rows.map((r) => r.cantidad);
      const precioCompraArr = rows.map((r) => r.precioCompra ?? null);
      const precioVentaArr = rows.map((r) => r.precioVenta ?? null);

      await manager.query(
        `
      UPDATE productos AS p
      SET 
        cantidad = data.cantidad,
        "precioCompra" = COALESCE(data."precioCompra", p."precioCompra"),
        "precioVenta" = COALESCE(data."precioVenta", p."precioVenta")
      FROM (
        SELECT
          unnest($1::int[]) AS "productoId",
          unnest($2::int[]) AS cantidad,
          unnest($3::numeric[]) AS "precioCompra",
          unnest($4::numeric[]) AS "precioVenta"
      ) AS data
      WHERE p.id = data."productoId"
      `,
        [productoIdsArr, cantidadesArr, precioCompraArr, precioVentaArr],
      );

      // =========================
      // 2. UPDATE MONTURAS
      // =========================
      const marcaArr = rows.map((r) => r.marca ?? null);
      const materialArr = rows.map((r) => r.material ?? null);
      const colorArr = rows.map((r) => r.color ?? null);
      const codigoArr = rows.map((r) => r.codigo ?? null);
      const codigoMonturaArr = rows.map((r) => r.codigoMontura ?? null);
      const tallaArr = rows.map((r) => r.talla ?? null);
      const formaFacialArr = rows.map((r) => r.formaFacial ?? null);
      const sexoArr = rows.map((r) => r.sexo ?? null);
      const clasificacionArr = rows.map((r) => r.clasificacion ?? null);

      await manager.query(
        `
      UPDATE monturas AS m
      SET
        marca = COALESCE(data.marca, m.marca),
        material = COALESCE(data.material, m.material),
        color = COALESCE(data.color, m.color),
        codigo = COALESCE(data.codigo, m.codigo),
        "codigoMontura" = COALESCE(data."codigoMontura", m."codigoMontura"),
        talla = COALESCE(data.talla, m.talla),
        "formaFacial" = COALESCE(data."formaFacial", m."formaFacial"),
        sexo = COALESCE(data.sexo, m.sexo),
        clasificacion = COALESCE(data.clasificacion, m.clasificacion)
      FROM (
        SELECT
          unnest($1::int[]) AS "productoId",
          unnest($2::text[]) AS marca,
          unnest($3::text[]) AS material,
          unnest($4::text[]) AS color,
          unnest($5::text[]) AS codigo,
          unnest($6::text[]) AS "codigoMontura",
          unnest($7::text[]) AS talla,
          unnest($8::text[]) AS "formaFacial",
          unnest($9::text[]) AS sexo,
          unnest($10::text[]) AS clasificacion
      ) AS data
      INNER JOIN productos AS p ON p.id = data."productoId"
      WHERE m.id = p."monturaId"
      `,
        [
          productoIdsArr,
          marcaArr,
          materialArr,
          colorArr,
          codigoArr,
          codigoMonturaArr,
          tallaArr,
          formaFacialArr,
          sexoArr,
          clasificacionArr,
        ],
      );

      return {
        ok: true,
        actualizados: rows.length,
        total: rows.length,
      };
    });
  }

  // ========================================================================================================
  // ========================================================================================================
  //                                           👜 SECCIÓN ACCESORIOS
  // ========================================================================================================
  // ========================================================================================================

  // ✅  METODO REVISADO CON TODOS SUS SUS DTOS Y ENTITIES
  async crearAccesorio(datosParaCrearAccesorioDto: DatosParaCrearAccesorioDto) {
    return this.dataSource.transaction(async (manager) => {
      // 1. Crear el registro único en el catálogo de accesorios
      const accesorio = await manager.save(
        manager.create(Accesorio, {
          nombre: datosParaCrearAccesorioDto.nombre,
          codigoAccesorio: datosParaCrearAccesorioDto.codigoAccesorio,
          color: datosParaCrearAccesorioDto.color,
          atributo: datosParaCrearAccesorioDto.atributo,
          clasificacion: datosParaCrearAccesorioDto.clasificacion ?? '',
          imagenUrl: datosParaCrearAccesorioDto.imagenUrl,
        }),
      );

      // 2. Inicializar stock en todas las sedes (cantidad 0, con los precios base)
      const sedes = await manager.find(Sede);

      const productosParaGuardar = sedes.map((sede) =>
        manager.create(Producto, {
          nombre: datosParaCrearAccesorioDto.nombre,
          tipo: TipoProducto.ACCESORIO,
          cantidad:
            sede.id === datosParaCrearAccesorioDto.sedeId
              ? Number(datosParaCrearAccesorioDto.cantidad) || 0
              : 0,
          sedeId: sede.id,
          ubicacion: '',
          precioCompra: datosParaCrearAccesorioDto.precioCompra,
          precioVenta: datosParaCrearAccesorioDto.precioVenta,
          accesorioId: accesorio.id,
        }),
      );

      const productosGuardados = await manager.save(
        Producto,
        productosParaGuardar,
      );

      for (const prodSaved of productosGuardados) {
        if (prodSaved.cantidad > 0) {
          // Kardex: Registro de movimiento
          await this.kardexService.registrarMovimiento(manager, {
            sedeId: prodSaved.sedeId,
            tipoProducto: TipoProducto.ACCESORIO,
            productoId: prodSaved.id,
            origenEvento: OrigenEventoKardex.CREACION_INICIAL,
            cantidadAnterior: 0,
            cantidadMovimiento: prodSaved.cantidad,
          });
        }
      }

      return {
        accesorio: {
          ...accesorio,
          precioCompra: datosParaCrearAccesorioDto.precioCompra,
          precioVenta: datosParaCrearAccesorioDto.precioVenta,
        },
        sedesInicializadas: sedes.length,
      };
    });
  }

  //
  async obtenerAccesorios(sedeId: number) {
    const productos = await this.dataSource
      .getRepository(Producto)
      .createQueryBuilder('producto')
      .innerJoinAndSelect('producto.accesorio', 'accesorio')
      .innerJoinAndSelect('producto.sede', 'sede')
      .where('producto.sedeId = :sedeId', { sedeId })
      .andWhere('producto.activo = :activo', { activo: true })
      .andWhere('producto.tipo = :tipo', { tipo: TipoProducto.ACCESORIO })
      .andWhere('producto.cantidad > 0')
      .orderBy('producto.createdAt', 'DESC')
      .getMany();

    return productos.map((p) => ({
      id: p.id,
      accesorioId: p.accesorio?.id,
      codigoAccesorio: p.accesorio.codigoAccesorio,
      precioCompra: Number(p.precioCompra),
      precioVenta: Number(p.precioVenta),
      nombre: p.accesorio.nombre,
      color: p.accesorio.color,
      atributo: p.accesorio.atributo,
      clasificacion: p.accesorio.clasificacion,
      imagenUrl: p.accesorio.imagenUrl,
      createdAt: p.accesorio.createdAt,
      producto: {
        id: p.id,
        sedeId: p.sedeId,
        cantidad: p.cantidad,
        ubicacion: p.ubicacion,
        activo: p.activo,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      },
    }));
  }

  //* Buscar  accesorio ILIKE ... */
  async buscarAccesorio(
    sedeId: number,
    nombre?: string,
    limite = 50,
    desplazamiento = 0,
  ) {
    const queryBuilder = this.dataSource
      .getRepository(Producto)
      .createQueryBuilder('producto')
      .innerJoinAndSelect('producto.accesorio', 'accesorio')
      .where('producto.sedeId = :sedeId', { sedeId })
      .andWhere('producto.activo = :activo', { activo: true })
      .andWhere('producto.tipo = :tipo', { tipo: TipoProducto.ACCESORIO });

    if (nombre) {
      const termino = nombre.trim();
      const esNumero = !isNaN(Number(termino)) && /^\d+$/.test(termino);

      if (esNumero) {
        queryBuilder.andWhere(
          '(accesorio.id = :idExacto OR accesorio.codigoAccesorio = :codigoExacto OR accesorio.nombre ILIKE :term)',
          {
            idExacto: Number(termino),
            codigoExacto: termino,
            term: `%${termino}%`,
          },
        );
      } else {
        queryBuilder.andWhere(
          '(accesorio.nombre ILIKE :term OR accesorio.codigoAccesorio ILIKE :term OR accesorio.clasificacion ILIKE :term)',
          { term: `%${termino}%` },
        );
      }
    }

    const [productos, total] = await queryBuilder
      .orderBy('producto.createdAt', 'DESC')
      .take(limite)
      .skip(desplazamiento)
      .getManyAndCount();

    const mappedAccesorios = productos.map((p) => ({
      id: p.accesorio.id,
      nombre: p.accesorio.nombre,
      precioVenta: Number(p.precioVenta),
      productoId: p.id,
      clasificacion: p.accesorio.clasificacion,
      imagenUrl: p.accesorio.imagenUrl,
      producto: {
        id: p.id,
        cantidad: p.cantidad,
      },
    }));

    return { total, accesorios: mappedAccesorios };
  }

  // Busqueda para el inventario de accesorisos
  async obtenerAccesorioPorBusqueda(busqueda: string, sedeId: number) {
    const termino = busqueda?.trim() || '';

    const queryBuilder = this.dataSource
      .getRepository(Producto)
      .createQueryBuilder('producto')
      .innerJoinAndSelect('producto.accesorio', 'accesorio')
      .where('producto.sedeId = :sedeId', { sedeId })
      .andWhere('producto.activo = :activo', { activo: true })
      .andWhere('producto.tipo = :tipo', { tipo: TipoProducto.ACCESORIO });

    const esNumero = !isNaN(Number(termino)) && termino !== '';

    if (esNumero) {
      queryBuilder.andWhere(
        '(accesorio.id = :idExacto OR accesorio.codigoAccesorio = :codigoExacto)',
        {
          idExacto: Number(termino),
          codigoExacto: termino,
        },
      );
    } else {
      queryBuilder.andWhere(
        '(accesorio.codigoAccesorio ILIKE :busqueda OR accesorio.nombre ILIKE :busqueda OR accesorio.clasificacion ILIKE :busqueda)',
        { busqueda: `%${termino}%` },
      );
    }

    const producto = await queryBuilder.getOne();

    if (!producto || !producto.accesorio) {
      throw new NotFoundException({
        message: `No se encontró accesorio con el código o nombre: "${termino}" en esta sede`,
      });
    }

    return {
      accesorio: {
        id: producto.accesorio.id,
        codigo: producto.accesorio.codigoAccesorio,
        productoId: String(producto.id),
        precio: Number(producto.precioVenta),
        nombre: producto.accesorio.nombre,
      },
      stock: {
        id: producto.id,
        cantidad: producto.cantidad,
        stockAntesInventario: producto.stockAntesInventario,
        ubicacion: producto.ubicacion || '',
        updateAt: producto.updatedAt
          ? producto.updatedAt.toISOString()
          : new Date().toISOString(),
      },
    };
  }

  async actualizarAccesorio(
    id: number,
    updateAccesorioDto: UpdateAccesorioDto,
  ) {
    try {
      await this.dataSource.transaction(async (manager) => {
        const accesorioRepo = manager.getRepository(Accesorio);
        const productoRepo = manager.getRepository(Producto);

        const producto = await productoRepo.findOne({
          where: { id },
          relations: ['accesorio'],
        });

        if (!producto) {
          throw new NotFoundException({ message: 'Producto no encontrado' });
        }

        const {
          activo,
          ubicacion,
          cantidad,
          productoId,
          precioCompra,
          precioVenta,
          ...datosAccesorio
        } = updateAccesorioDto;

        try {
          await accesorioRepo.update(producto.accesorio.id, datosAccesorio);
          await productoRepo.update(id, {
            cantidad,
            ubicacion,
            precioCompra,
            precioVenta,
            activo: activo !== undefined ? activo : undefined,
          });
        } catch (error: any) {
          throw new BadRequestException({
            message: 'Error al actualizar el accesorio: ' + error.message,
          });
        }
      });

      return { message: 'Accesorio actualizado correctamente' };
    } catch (error: any) {
      if (
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      )
        throw error;
      throw new InternalServerErrorException({
        message:
          'Ocurrió un error inesperado al actualizar el accesorio: ' +
          error.message,
      });
    }
  }

  async eliminarAccesorio(id: number) {
    try {
      const producto = await this.dataSource.getRepository(Producto).findOne({
        where: { id },
      });
      if (!producto) {
        throw new NotFoundException({ message: 'Producto no encontrado' });
      }

      await this.dataSource.getRepository(Producto).update(id, {
        activo: false,
      });

      return { message: 'Accesorio eliminado/desactivado correctamente' };
    } catch (error: any) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      throw new InternalServerErrorException({
        message: 'Error al eliminar el accesorio: ' + error.message,
      });
    }
  }

  async insertarAccesoriosExcel(file: Express.Multer.File) {
    const workbook = new ExcelJS.Workbook();
    const excelBuffer: any = Buffer.from(file.buffer);
    await workbook.xlsx.load(excelBuffer);
    const worksheet = workbook.worksheets[0];

    const errores = validarExcelInsercion(
      worksheet,
      crearAccesoriosExcelSchema,
    );
    if (errores.length > 0) {
      throw new BadRequestException({
        message: `Excel inválido:\n${errores.join('\n')}`,
      });
    }

    const headerRow = worksheet.getRow(1);
    const values = headerRow.values as ExcelJS.CellValue[];
    const headersExcel = values
      .slice(1)
      .map((value) => String(value ?? '').trim());

    const rows: FilaExcelAccesorio[] = [];
    const erroresTipo: string[] = [];
    let targetSedeId: number | null = null;

    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return; // Saltar cabecera

      const getByHeader = (headerName: string) => {
        const index = headersExcel.indexOf(headerName);
        if (index === -1) return null;
        return row.getCell(index + 1).value;
      };

      const tipo = String(getByHeader(HEADERS_ACCESORIO_EXCEL.TIPO) ?? '')
        .trim()
        .toUpperCase();
      if (tipo !== TipoProducto.ACCESORIO) {
        erroresTipo.push(
          `Fila ${rowNumber}: El campo TIPO debe ser "${TipoProducto.ACCESORIO}" (se encontró "${tipo}")`,
        );
      }

      const rowSedeId = Number(getByHeader(HEADERS_ACCESORIO_EXCEL.SEDE) || 0);

      if (targetSedeId === null) targetSedeId = rowSedeId;

      if (rowSedeId !== targetSedeId) {
        throw new BadRequestException({
          message:
            'Excel inválido: Todas las filas del Excel deben pertenecer a la misma sede.',
        });
      }

      rows.push({
        codigoAccesorio: String(getByHeader(HEADERS_ACCESORIO_EXCEL.CODIGO)),
        nombre: String(getByHeader(HEADERS_ACCESORIO_EXCEL.NOMBRE)),
        precioCompra: Number(
          getByHeader(HEADERS_ACCESORIO_EXCEL.PRECIO_COMPRA),
        ),
        precioVenta: Number(getByHeader(HEADERS_ACCESORIO_EXCEL.PRECIO_VENTA)),
        color: String(getByHeader(HEADERS_ACCESORIO_EXCEL.COLOR)),
        clasificacion: String(
          getByHeader(HEADERS_ACCESORIO_EXCEL.CLASIFICACION) ?? '',
        ) as ClasificacionAccesorios,
        cantidad: Number(getByHeader(HEADERS_ACCESORIO_EXCEL.CANTIDAD) || 0),
        sedeId: rowSedeId,
      });
    });

    if (erroresTipo.length > 0) {
      throw new BadRequestException({
        message: `Excel inválido:\n${erroresTipo.join('\n')}`,
      });
    }

    return this.insertarAccesoriosMasivo(rows);
  }

  private async insertarAccesoriosMasivo(rows: FilaExcelAccesorio[]) {
    if (rows.length === 0) {
      throw new BadRequestException({
        message: 'Excel inválido: no hay filas para procesar',
      });
    }

    return this.dataSource.transaction(async (manager) => {
      const allSedes = await manager.find(Sede);

      // 1. Crear un Accesorio nuevo por cada fila (el código de accesorio no es único, se puede repetir)
      const accesoriosCreados = await manager.save(
        Accesorio,
        rows.map((r) =>
          manager.create(Accesorio, {
            codigoAccesorio: r.codigoAccesorio,
            nombre: r.nombre,
            color: r.color,
            clasificacion: r.clasificacion,
          }),
        ),
      );

      // 2. Crear Productos para todas las sedes con cantidad 0 y mismos precios
      const productosParaGuardar: Producto[] = [];

      for (let i = 0; i < accesoriosCreados.length; i++) {
        const accesorio = accesoriosCreados[i];
        const r = rows[i];

        for (const sede of allSedes) {
          productosParaGuardar.push(
            manager.create(Producto, {
              nombre: r.nombre,
              tipo: TipoProducto.ACCESORIO,
              sedeId: sede.id,
              cantidad: sede.id === r.sedeId ? r.cantidad : 0,
              ubicacion: '',
              precioCompra: r.precioCompra,
              precioVenta: r.precioVenta,
              accesorioId: accesorio.id,
            }),
          );
        }
      }

      const productosGuardados = await manager.save(
        Producto,
        productosParaGuardar,
      );

      for (const prodSaved of productosGuardados) {
        if (prodSaved.cantidad > 0) {
          // Kardex: Registro de movimiento
          await this.kardexService.registrarMovimiento(manager, {
            sedeId: prodSaved.sedeId,
            tipoProducto: TipoProducto.ACCESORIO,
            productoId: prodSaved.id,
            origenEvento: OrigenEventoKardex.CARGA_EXCEL,
            cantidadAnterior: 0,
            cantidadMovimiento: prodSaved.cantidad,
          });
        }
      }

      return {
        ok: true,
        accesorios: accesoriosCreados.length,
        total: rows.length,
      };
    });
  }

  async obtenerAccesoriosExcel(sedeId: number) {
    return this.dataSource
      .getRepository(Producto)
      .createQueryBuilder('producto')
      .innerJoin('producto.accesorio', 'accesorio')
      .innerJoin('producto.sede', 'sede')
      .where('producto.sedeId = :sedeId', { sedeId })
      .andWhere('producto.activo = :activo', { activo: true })
      .andWhere('producto.tipo = :tipo', { tipo: TipoProducto.ACCESORIO })
      .select([
        `producto.id AS "${HEADERS_ACCESORIO_EXCEL.PRODUCTO_ID}"`,
        `accesorio.codigoAccesorio AS "${HEADERS_ACCESORIO_EXCEL.CODIGO}"`,
        `accesorio.nombre AS "${HEADERS_ACCESORIO_EXCEL.NOMBRE}"`,
        `producto.precioCompra AS "${HEADERS_ACCESORIO_EXCEL.PRECIO_COMPRA}"`,
        `producto.precioVenta AS "${HEADERS_ACCESORIO_EXCEL.PRECIO_VENTA}"`,
        `accesorio.color AS "${HEADERS_ACCESORIO_EXCEL.COLOR}"`,
        `accesorio.clasificacion AS "${HEADERS_ACCESORIO_EXCEL.CLASIFICACION}"`,
        `producto.cantidad AS "${HEADERS_ACCESORIO_EXCEL.CANTIDAD}"`,
        `producto.tipo AS "${HEADERS_ACCESORIO_EXCEL.TIPO}"`,
        `sede.id AS "${HEADERS_ACCESORIO_EXCEL.SEDE}"`,
      ])
      .orderBy('producto.createdAt', 'DESC')
      .getRawMany();
  }

  async editarAccesoriosExcel(file: Express.Multer.File) {
    const workbook = new ExcelJS.Workbook();
    const excelBuffer: any = Buffer.from(file.buffer);
    await workbook.xlsx.load(excelBuffer);
    const worksheet = workbook.worksheets[0];
    const noValidarOtrosHeaders = false;
    const errores = validarExcelInsercion(
      worksheet,
      editarAccesoriosExcelSchema,
      noValidarOtrosHeaders,
    );

    if (errores.length > 0) {
      throw new BadRequestException({
        message: `Excel inválido:\n${errores.join('\n')}`,
      });
    }

    const headerRow = worksheet.getRow(1);
    const values = headerRow.values as ExcelJS.CellValue[];
    const headersExcel = values
      .slice(1)
      .map((value) => String(value ?? '').trim());

    const rows: FilaExcelEditarAccesorio[] = [];

    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;

      const getByHeader = (headerName: string) => {
        const index = headersExcel.indexOf(headerName);
        if (index === -1) return null;
        return row.getCell(index + 1).value;
      };

      rows.push({
        productoId: Number(getByHeader(HEADERS_ACCESORIO_EXCEL.PRODUCT_ID)),
        codigoAccesorio: String(
          getByHeader(HEADERS_ACCESORIO_EXCEL.CODIGO) || '',
        ),
        nombre: String(getByHeader(HEADERS_ACCESORIO_EXCEL.NOMBRE) || ''),
        precioCompra: Number(
          getByHeader(HEADERS_ACCESORIO_EXCEL.PRECIO_COMPRA) || 0,
        ),
        precioVenta: Number(
          getByHeader(HEADERS_ACCESORIO_EXCEL.PRECIO_VENTA) || 0,
        ),
        color: String(getByHeader(HEADERS_ACCESORIO_EXCEL.COLOR) || ''),
        clasificacion: String(
          getByHeader(HEADERS_ACCESORIO_EXCEL.CLASIFICACION) || '',
        ),
        cantidad: Number(getByHeader(HEADERS_ACCESORIO_EXCEL.CANTIDAD) || 0),
      });
    });

    return this.actualizarStockAccesoriosMasivo(rows);
  }

  private async actualizarStockAccesoriosMasivo(
    rows: FilaExcelEditarAccesorio[],
  ) {
    return this.dataSource.transaction(async (manager) => {
      if (rows.length === 0) {
        throw new BadRequestException({
          message: 'No existen filas para actualizar',
        });
      }

      const productoIds = [...new Set(rows.map((r) => r.productoId))];

      // Validar Productos
      const productosDB = await manager.find(Producto, {
        where: { id: In(productoIds), tipo: TipoProducto.ACCESORIO },
        select: ['id', 'sedeId', 'tipo', 'cantidad'],
      });

      const productoMap = new Map(productosDB.map((p) => [p.id, p]));
      const productosFaltantes = productoIds.filter(
        (id) => !productoMap.has(id),
      );

      if (productosFaltantes.length > 0) {
        throw new BadRequestException({
          message: `Los siguientes PRODUCTOS no existen: ${productosFaltantes.join(', ')}`,
        });
      }

      for (const r of rows) {
        const prod = productoMap.get(r.productoId);
        if (prod) {
          const cantidadAnterior = prod.cantidad;
          const cantidadMovimiento = r.cantidad - cantidadAnterior;
          if (cantidadMovimiento !== 0) {
            // Kardex: Registro de movimiento
            await this.kardexService.registrarMovimiento(manager, {
              sedeId: prod.sedeId,
              tipoProducto: TipoProducto.ACCESORIO,
              productoId: prod.id,
              origenEvento: OrigenEventoKardex.EDICION_EXCEL,
              cantidadAnterior,
              cantidadMovimiento,
            });
          }
        }
      }

      // 1. UPDATE STOCK Y PRECIOS (PRODUCTOS)
      const productoIdsArr = rows.map((r) => r.productoId);
      const cantidadesArr = rows.map((r) => r.cantidad);
      const precioCompraArr = rows.map((r) => r.precioCompra ?? null);
      const precioVentaArr = rows.map((r) => r.precioVenta ?? null);

      await manager.query(
        `
      UPDATE productos AS p
      SET 
        cantidad = data.cantidad,
        "precioCompra" = COALESCE(data."precioCompra", p."precioCompra"),
        "precioVenta" = COALESCE(data."precioVenta", p."precioVenta")
      FROM (
        SELECT
          unnest($1::int[]) AS "productoId",
          unnest($2::int[]) AS cantidad,
          unnest($3::numeric[]) AS "precioCompra",
          unnest($4::numeric[]) AS "precioVenta"
      ) AS data
      WHERE p.id = data."productoId"
      `,
        [productoIdsArr, cantidadesArr, precioCompraArr, precioVentaArr],
      );

      // 2. UPDATE ACCESORIOS
      const nombreArr = rows.map((r) => r.nombre ?? null);
      const colorArr = rows.map((r) => r.color ?? null);
      const codigoAccesorioArr = rows.map((r) => r.codigoAccesorio ?? null);
      const clasificacionArr = rows.map((r) => r.clasificacion ?? null);

      await manager.query(
        `
      UPDATE accesorios AS a
      SET
        nombre = COALESCE(data.nombre, a.nombre),
        color = COALESCE(data.color, a.color),
        "codigoAccesorio" = COALESCE(data."codigoAccesorio", a."codigoAccesorio"),
        clasificacion = COALESCE(data.clasificacion, a.clasificacion)
      FROM (
        SELECT
          unnest($1::int[]) AS "productoId",
          unnest($2::text[]) AS nombre,
          unnest($3::text[]) AS color,
          unnest($4::text[]) AS "codigoAccesorio",
          unnest($5::text[]) AS clasificacion
      ) AS data
      INNER JOIN productos AS p ON p.id = data."productoId"
      WHERE a.id = p."accesorioId"
      `,
        [
          productoIdsArr,
          nombreArr,
          colorArr,
          codigoAccesorioArr,
          clasificacionArr,
        ],
      );

      return {
        ok: true,
        actualizados: rows.length,
        total: rows.length,
      };
    });
  }

  async obtenerStockOtrasSedes(productoId: number) {
    const productoActual = await this.dataSource
      .getRepository(Producto)
      .findOne({
        where: { id: productoId },
        select: ['id', 'sedeId', 'tipo', 'monturaId', 'accesorioId'],
      });

    if (!productoActual) {
      throw new NotFoundException({
        message: `Producto con ID ${productoId} no encontrado`,
      });
    }

    const esMontura = productoActual.tipo === TipoProducto.MONTURA;
    const modeloId = esMontura
      ? productoActual.monturaId
      : productoActual.accesorioId;

    if (!modeloId) {
      return [];
    }

    const productosOtrasSedes = await this.dataSource
      .getRepository(Producto)
      .find({
        where: esMontura
          ? {
              monturaId: modeloId,
              sedeId: Not(productoActual.sedeId),
              activo: true,
            }
          : {
              accesorioId: modeloId,
              sedeId: Not(productoActual.sedeId),
              activo: true,
            },
        relations: ['sede'],
        select: {
          id: true,
          sedeId: true,
          cantidad: true,
          ubicacion: true,
          sede: { id: true, nombre: true },
        },
      });

    return productosOtrasSedes.map((p) => ({
      productoId: p.id,
      sedeId: p.sedeId,
      nombreSede: p.sede?.nombre || `Sede #${p.sedeId}`,
      cantidad: p.cantidad,
      ubicacion: p.ubicacion || '',
    }));
  }

  async buscarProductoParaTraslado(
    sedeId: number,
    tipo: string,
    busqueda?: string,
  ) {
    const rawBusqueda = busqueda?.trim();
    if (!rawBusqueda) return [];

    const term = `%${rawBusqueda}%`;

    // 1. MONTURA
    if (tipo === TipoProducto.MONTURA || tipo === 'MONTURA') {
      const qb = this.dataSource
        .getRepository(Producto)
        .createQueryBuilder('p')
        .leftJoinAndSelect('p.montura', 'm')
        .where('p.sedeId = :sedeId', { sedeId: Number(sedeId) })
        .andWhere('p.tipo = :tipo', { tipo: TipoProducto.MONTURA })
        .andWhere('p.activo = true')
        .andWhere(
          '(p.nombre ILIKE :term OR m.codigo ILIKE :term OR m.codigoMontura ILIKE :term OR m.marca ILIKE :term OR m.material ILIKE :term)',
          { term },
        );

      const productos = await qb.take(50).getMany();
      return productos.map((p) => ({
        id: p.id,
        productoId: p.id,
        stockId: null,
        nombre: p.nombre,
        tipoProducto: TipoProducto.MONTURA,
        codigo: p.montura?.codigo || p.montura?.codigoMontura || '',
        marca: p.montura?.marca || '',
        material: p.montura?.material || '',
        cantidad: p.cantidad,
      }));
    }

    // 2. ACCESORIO
    if (tipo === TipoProducto.ACCESORIO || tipo === 'ACCESORIO') {
      const qb = this.dataSource
        .getRepository(Producto)
        .createQueryBuilder('p')
        .leftJoinAndSelect('p.accesorio', 'a')
        .where('p.sedeId = :sedeId', { sedeId: Number(sedeId) })
        .andWhere('p.tipo = :tipo', { tipo: TipoProducto.ACCESORIO })
        .andWhere('p.activo = true')
        .andWhere(
          '(p.nombre ILIKE :term OR a.codigoAccesorio ILIKE :term OR a.nombre ILIKE :term)',
          { term },
        );

      const productos = await qb.take(50).getMany();
      return productos.map((p) => ({
        id: p.id,
        productoId: p.id,
        stockId: null,
        nombre: p.accesorio?.nombre || p.nombre,
        tipoProducto: TipoProducto.ACCESORIO,
        codigo: p.accesorio?.codigoAccesorio || '',
        cantidad: p.cantidad,
      }));
    }

    // 3. LENTE
    if (tipo === TipoProducto.LENTE) {
      const partes = rawBusqueda.trim().split(/\s+/);
      const qb = this.stockRepository
        .createQueryBuilder('s')
        .leftJoinAndSelect('s.lente', 'l')
        .where('s.sedeId = :sedeId', { sedeId: Number(sedeId) });
      console.log(partes, ' ARTES');

      // Si alguno es 0.00 va como NULL
      // Para neutro tomaria ambos nulos genial ..
      if (partes.length >= 2) {
        const num1 = partes[0];
        const num2 = partes[1];
        const esfCond = num1 === '0' ? 's.esf IS NULL' : 's.esf = :num1';
        const cylCond = num2 === '0' ? 's.cyl IS NULL' : 's.cyl = :num2';
        qb.andWhere(`${esfCond} AND ${cylCond}`, { num1, num2 });
      }

      const stocks = await qb
        .orderBy('l.marca', 'ASC')
        .addOrderBy('s.esf', 'ASC')
        .addOrderBy('s.cyl', 'ASC')
        .getMany();

      console.log(
        'STOCKS DIRECTOS DE BD:',
        stocks.map((s) => ({
          id: s.id,
          esf: s.esf,
          cyl: s.cyl,
          marca: s.lente?.marca,
        })),
      );

      return stocks.map((s) => ({
        id: s.id,
        productoId: null,
        stockId: s.id,
        lenteId: s.lenteId,
        nombre: `${s.lente?.marca} ${s.lente?.material}`.trim(),
        tipoProducto: TipoProducto.LENTE,
        marca: s.lente?.marca,
        material: s.lente?.material,
        sph: Number(s.esf),
        cyl: Number(s.cyl),
        cantidad: s.cantidad,
      }));
    }

    return [];
  }
}
