// Respuestas SOAP del web service e-Pak de OCA (LOG-02 · ADR-323).
// Los métodos y parámetros salen de la doc pública de OCA Developers
// (https://developers.oca.com.ar/epak.html, consultada el 2027-01-01). La doc
// no muestra las respuestas: la forma (DataSet .NET con xs:schema +
// diffgr:diffgram) y los nombres de columnas son los que registra el cliente
// comunitario `oca-epak` (ombulabs, spec/support/vcr_cassettes), con datos
// anonimizados. NO son respuestas capturadas por nosotros (no hay
// credenciales): se validan en LOG-H01. Los tests nunca llaman a OCA.

const env = (body: string) =>
  `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema"><soap:Body>${body}</soap:Body></soap:Envelope>`;

const dataSet = (schemaId: string, rows: string) =>
  `<xs:schema id="${schemaId}" xmlns="" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:msdata="urn:schemas-microsoft-com:xml-msdata"><xs:element name="${schemaId}" msdata:IsDataSet="true" msdata:Locale=""><xs:complexType><xs:choice minOccurs="0" maxOccurs="unbounded"><xs:element name="Table"><xs:complexType><xs:sequence><xs:element name="Dummy" type="xs:string" minOccurs="0" /></xs:sequence></xs:complexType></xs:element></xs:choice></xs:complexType></xs:element></xs:schema>` +
  `<diffgr:diffgram xmlns:msdata="urn:schemas-microsoft-com:xml-msdata" xmlns:diffgr="urn:schemas-microsoft-com:xml-diffgram-v1"><${schemaId} xmlns="">${rows}</${schemaId}></diffgr:diffgram>`;

const wrap = (method: string, inner: string) => env(`<${method}Response xmlns="#Oca_e_Pak"><${method}Result>${inner}</${method}Result></${method}Response>`);

/** Tarifar_Envio_Corporativo → 200 con una tarifa. */
export const TARIFA_OK = wrap(
  "Tarifar_Envio_Corporativo",
  dataSet(
    "NewDataSet",
    `<Table diffgr:id="Table1" msdata:rowOrder="0"><Tarifador>1</Tarifador><Precio>396.6900</Precio><idTiposervicio>3</idTiposervicio><Ambito>Nacional 1</Ambito><PlazoEntrega>9</PlazoEntrega><Adicional>0.0000</Adicional><Total>396.6900</Total><XML>&lt;row Tarifador="1" Precio="396.6900"/&gt;</XML></Table>`,
  ),
);

/** Tarifar_Envio_Corporativo → 200 a sucursal (más barata). */
export const TARIFA_SUCURSAL = wrap(
  "Tarifar_Envio_Corporativo",
  dataSet(
    "NewDataSet",
    `<Table diffgr:id="Table1" msdata:rowOrder="0"><Tarifador>1</Tarifador><Precio>250.0000</Precio><idTiposervicio>3</idTiposervicio><Ambito>Nacional 1</Ambito><PlazoEntrega>7</PlazoEntrega><Adicional>10.5000</Adicional><Total>260.5000</Total></Table>`,
  ),
);

/** Tarifar_Envio_Corporativo con CUIT u operativa inválidos → 200 con el DataSet vacío. */
export const TARIFA_VACIA = wrap(
  "Tarifar_Envio_Corporativo",
  `<xs:schema id="NewDataSet" xmlns="" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:msdata="urn:schemas-microsoft-com:xml-msdata"><xs:element name="NewDataSet" msdata:IsDataSet="true" msdata:UseCurrentLocale="true"><xs:complexType><xs:choice minOccurs="0" maxOccurs="unbounded" /></xs:complexType></xs:element></xs:schema><diffgr:diffgram xmlns:msdata="urn:schemas-microsoft-com:xml-msdata" xmlns:diffgr="urn:schemas-microsoft-com:xml-diffgram-v1" />`,
);

/** GetCentrosImposicionConServiciosByCP(1838) → 200 (campos con espacios de relleno, como los devuelve OCA). */
export const CENTROS = env(
  `<GetCentrosImposicionConServiciosByCPResponse xmlns="#Oca_e_Pak"><GetCentrosImposicionConServiciosByCPResult><CentrosDeImposicion xmlns="">` +
    `<Centro><IdCentroImposicion>258</IdCentroImposicion><Sigla>A01</Sigla><Sucursal>LOCUTORIO DE PRUEBA           </Sucursal><Calle>ALSINA                        </Calle><Numero>926  </Numero><Localidad>BURZACO                  </Localidad><CodigoPostal>1852    </CodigoPostal><Provincia>BUENOS AIRES                  </Provincia><Latitud>-34.82806</Latitud><Longitud>-58.398887</Longitud><TipoAgencia>Agente Oficial</TipoAgencia><HorarioAtencion>A Confirmar</HorarioAtencion><Servicios><Servicio><IdTipoServicio>1</IdTipoServicio><ServicioDesc>Admisión de paquetes</ServicioDesc></Servicio></Servicios></Centro>` +
    `<Centro><IdCentroImposicion>2</IdCentroImposicion><Sigla>ADG</Sigla><Sucursal>LUIS GUILLON                  </Sucursal><Calle>BOULEVARD BS. AS.             </Calle><Numero>1459 </Numero><Torre> </Torre><Piso>     </Piso><Depto>    </Depto><Localidad>LUIS GUILLON             </Localidad><CodigoPostal>1838    </CodigoPostal><Provincia>BUENOS AIRES                  </Provincia><Telefono>4367-5729      </Telefono><Latitud>-34.80982941</Latitud><Longitud>-58.44765759</Longitud><TipoAgencia>Sucursal OCA</TipoAgencia><HorarioAtencion>Lun a Vie 8:30 a 18 hs. </HorarioAtencion><SucursalOCA>ADG</SucursalOCA><Servicios><Servicio><IdTipoServicio>1</IdTipoServicio><ServicioDesc>Admisión de paquetes</ServicioDesc></Servicio><Servicio><IdTipoServicio>2</IdTipoServicio><ServicioDesc>Entrega de paquetes</ServicioDesc></Servicio></Servicios></Centro>` +
    `<Centro><IdCentroImposicion>262</IdCentroImposicion><Sigla>A05</Sigla><Sucursal>FARMACIA DE PRUEBA            </Sucursal><Calle>ALMAFUERTE                    </Calle><Numero>130  </Numero><Localidad>GLEW                     </Localidad><CodigoPostal>1856    </CodigoPostal><Provincia>BUENOS AIRES                  </Provincia><Latitud>-34.88872529</Latitud><Longitud>-58.38158371</Longitud><TipoAgencia>Agente Oficial</TipoAgencia><HorarioAtencion>A Confirmar</HorarioAtencion><Servicios><Servicio><IdTipoServicio>2</IdTipoServicio><ServicioDesc>Entrega de paquetes</ServicioDesc></Servicio></Servicios></Centro>` +
    `</CentrosDeImposicion></GetCentrosImposicionConServiciosByCPResult></GetCentrosImposicionConServiciosByCPResponse>`,
);

const resultado = (rows: string) =>
  wrap(
    "IngresoORMultiplesRetiros_v2",
    `<xs:schema id="Resultado" xmlns="" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:msdata="urn:schemas-microsoft-com:xml-msdata"><xs:element name="Resultado" msdata:IsDataSet="true" msdata:Locale=""><xs:complexType><xs:choice minOccurs="0" maxOccurs="unbounded"><xs:element name="Resumen" /><xs:element name="DetalleIngresos" /><xs:element name="DetalleRechazos" /></xs:choice></xs:complexType></xs:element></xs:schema>` +
      `<diffgr:diffgram xmlns:msdata="urn:schemas-microsoft-com:xml-msdata" xmlns:diffgr="urn:schemas-microsoft-com:xml-diffgram-v1"><Resultado xmlns="">${rows}</Resultado></diffgr:diffgram>`,
  );

const RESUMEN = (ok: number, ko: number) =>
  `<Resumen diffgr:id="Resumen1" msdata:rowOrder="0"><CodigoOperacion>13150502</CodigoOperacion><FechaIngreso>2027-01-01T11:43:50.607-03:00</FechaIngreso><mailUsuario>prueba@example.com</mailUsuario><CantidadRegistros>1</CantidadRegistros><CantidadIngresados>${ok}</CantidadIngresados><CantidadRechazados>${ko}</CantidadRechazados></Resumen>`;

/** IngresoORMultiplesRetiros_v2 → 200 con el envío ingresado. */
export const INGRESO_OK = resultado(
  RESUMEN(1, 0) +
    `<DetalleIngresos diffgr:id="DetalleIngresos1" msdata:rowOrder="0"><Operativa>64665</Operativa><OrdenRetiro>35893457</OrdenRetiro><NumeroEnvio>1217400000000082171</NumeroEnvio><Remito>0f9a2b4c5d6e7f8091a2b3c4d5e6f7</Remito><Estado>Ingresado</Estado><sucursalDestino>ADG</sucursalDestino></DetalleIngresos>`,
);

/** IngresoORMultiplesRetiros_v2 → 200 con el envío rechazado. */
export const INGRESO_RECHAZO = resultado(
  RESUMEN(0, 1) +
    `<DetalleRechazos diffgr:id="DetalleRechazos1" msdata:rowOrder="0"><Operativa>64665</Operativa><Remito>0f9a2b4c5d6e7f8091a2b3c4d5e6f7</Remito><Motivo>El Codigo Postal de destino no es valido</Motivo><Cantidad>1</Cantidad></DetalleRechazos>`,
);

/** IngresoORMultiplesRetiros_v2 → 200 sólo con el resumen (sin detalle): en duda. */
export const INGRESO_SIN_DETALLE = resultado(RESUMEN(1, 0));

/** SOAP Fault de .NET (HTTP 500), como el que registra oca-epak para una etiqueta inexistente. */
export const FAULT_SIN_PAGINAS = env(
  `<soap:Fault><faultcode>soap:Server</faultcode><faultstring>Server was unable to process request. ---&gt; The document has no pages.</faultstring><detail /></soap:Fault>`,
);

/** SOAP Fault genérico del servidor (HTTP 500). */
export const FAULT_SERVIDOR = env(
  `<soap:Fault><faultcode>soap:Server</faultcode><faultstring>System.Web.Services.Protocols.SoapException: Server was unable to process request. ---&gt; System.Data.SqlClient.SqlException: Timeout expired &amp; reintente.
   at Oca.ePak.Tarifar()</faultstring><detail /></soap:Fault>`,
);

/** SOAP Fault del cliente (HTTP 500): parámetro mal formado. */
export const FAULT_CLIENTE = env(
  `<soap:Fault><faultcode>soap:Client</faultcode><faultstring>Server was unable to read request. ---&gt; There is an error in XML document (1, 350).</faultstring><detail /></soap:Fault>`,
);

/** Un PDF mínimo en Base64 ("%PDF-1.4 …"). */
export const PDF_B64 = btoa("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF");

export const ETIQUETA_OK = env(
  `<GetPdfDeEtiquetasPorOrdenOrNumeroEnvioResponse xmlns="#Oca_e_Pak"><GetPdfDeEtiquetasPorOrdenOrNumeroEnvioResult>${PDF_B64}</GetPdfDeEtiquetasPorOrdenOrNumeroEnvioResult></GetPdfDeEtiquetasPorOrdenOrNumeroEnvioResponse>`,
);

export const ETIQUETA_10X15 = ETIQUETA_OK.replace(/GetPdfDeEtiquetasPorOrdenOrNumeroEnvio/g, "GetPdfDeEtiquetasPorOrdenOrNumeroEnvioParaEtiquetadora");

/** Tracking_Pieza → 200 (columna "Desdcripcion_Estado" con la errata de OCA). */
export const TRACKING = wrap(
  "Tracking_Pieza",
  dataSet(
    "NewDataSet",
    `<Table diffgr:id="Table1" msdata:rowOrder="0"><NumeroEnvio>1217400000000082171</NumeroEnvio><Descripcion_Motivo>Sin Motivo</Descripcion_Motivo><Desdcripcion_Estado>En proceso de Admision - Suc: ZAPALA</Desdcripcion_Estado><SUC>Suc: ZAPALA</SUC><fecha>2016-12-13T00:00:00-03:00</fecha></Table>` +
      `<Table diffgr:id="Table2" msdata:rowOrder="1"><NumeroEnvio>1217400000000082171</NumeroEnvio><Descripcion_Motivo>Sin Motivo</Descripcion_Motivo><Desdcripcion_Estado>En Espera de Retiro por Sucursal - Suc: PLANTA VELEZ SARSFIELD</Desdcripcion_Estado><SUC>Suc: PLANTA VELEZ SARSFIELD</SUC><fecha>2017-01-13T00:00:00-03:00</fecha></Table>` +
      `<Table diffgr:id="Table3" msdata:rowOrder="2"><NumeroEnvio>1217400000000082171</NumeroEnvio><Descripcion_Motivo>Sin Motivo</Descripcion_Motivo><Desdcripcion_Estado>Entregado - Suc: PLANTA VELEZ SARSFIELD</Desdcripcion_Estado><SUC>Suc: PLANTA VELEZ SARSFIELD</SUC><fecha>2017-01-13T00:00:00-03:00</fecha></Table>`,
  ),
);

const anular = (code: string, msg: string) =>
  wrap("AnularOrdenGenerada", dataSet("NewDataSet", `<Table diffgr:id="Table1" msdata:rowOrder="0"><IdResult>${code}</IdResult><Mensaje>${msg}</Mensaje></Table>`));

/** AnularOrdenGenerada → códigos de la doc. */
export const ANULAR_OK = anular("100", "Anulación exitosa");
export const ANULAR_ESTADO = anular("130", "La Orden no puede ser anulada porque se encuentra en un estado incorrecto");
export const ANULAR_USUARIO = anular("110", "Usuario inválido");
