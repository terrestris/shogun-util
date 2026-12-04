import _isNil from 'lodash/isNil';
import _uniqueBy from 'lodash/uniqBy';

import OlCollection from 'ol/Collection';
import { Extent as OlExtent } from 'ol/extent';
import OlFeature from 'ol/Feature';
import OlFormatGeoJSON from 'ol/format/GeoJSON';
import OlFormatMVT from 'ol/format/MVT';
import OlWMTSCapabilities from 'ol/format/WMTSCapabilities';
import OlGeometry from 'ol/geom/Geometry';
import OlImageTile from 'ol/ImageTile';
import OlDblClickDragZoom from 'ol/interaction/DblClickDragZoom.js';
import { defaults as DefaultInteractions } from 'ol/interaction/defaults';
import OlDoubleClickZoom from 'ol/interaction/DoubleClickZoom';
import OlDragPan from 'ol/interaction/DragPan';
import OlDragRotate from 'ol/interaction/DragRotate';
import OlDragRotateAndZoom from 'ol/interaction/DragRotateAndZoom';
import OlDragZoom from 'ol/interaction/DragZoom';
import OlInteraction from 'ol/interaction/Interaction';
import OlKeyboardPan from 'ol/interaction/KeyboardPan';
import OlKeyboardZoom from 'ol/interaction/KeyboardZoom';
import OlMouseWheelZoom from 'ol/interaction/MouseWheelZoom';
import OlPinchRotate from 'ol/interaction/PinchRotate';
import OlPinchZoom from 'ol/interaction/PinchZoom';
import OlLayerBase from 'ol/layer/Base';
import OlLayerGroup from 'ol/layer/Group';
import OlImageLayer from 'ol/layer/Image';
import OlTileLayer from 'ol/layer/Tile';
import OlLayerVector from 'ol/layer/Vector';
import OlVectorTileLayer from 'ol/layer/VectorTile';
import { bbox as olStrategyBbox } from 'ol/loadingstrategy';
import {
  fromLonLat,
  Projection as OlProjection,
  ProjectionLike as OlProjectionLike,
  get as getProjObject
} from 'ol/proj';
import { Units } from 'ol/proj/Units';
import { CrossOriginAttribute as OlCrossOriginAttribute } from 'ol/source/DataTile';
import OlSourceImage from 'ol/source/Image';
import OlSourceImageTile from 'ol/source/ImageTile';
import OlTileWMS, { Options as OlTileWMSOptions } from 'ol/source/TileWMS';
import OlSourceVector from 'ol/source/Vector';
import OlSourceVectorTile from 'ol/source/VectorTile';
import {
  createLoader as createWmsLoader,
  LoaderOptions as WmsLoaderOptions
} from 'ol/source/wms';
import OlSourceWMTS, { optionsFromCapabilities } from 'ol/source/WMTS';
import OlTile from 'ol/Tile';
import { createXYZ } from 'ol/tilegrid';
import OlTileGrid from 'ol/tilegrid/TileGrid';
import OlTileGridWMTS from 'ol/tilegrid/WMTS';
import OlTileState from 'ol/TileState';
import {
  renderXYZTemplate
} from 'ol/uri';
import OlView, { ViewOptions as OlViewOptions } from 'ol/View';

import { apply as applyMapboxStyle } from 'ol-mapbox-style';

import Logger from '@terrestris/base-util/dist/Logger';
import { UrlUtil } from '@terrestris/base-util/dist/UrlUtil/UrlUtil';
import CapabilitiesUtil from '@terrestris/ol-util/dist/CapabilitiesUtil/CapabilitiesUtil';
import { MapUtil } from '@terrestris/ol-util/dist/MapUtil/MapUtil';
import { defaultProj4CrsDefinitions, ProjectionUtil } from '@terrestris/ol-util/dist/ProjectionUtil/ProjectionUtil';

import { allLayersByIds } from '../graphqlqueries/Layers';
import Application, { DefaultLayerTree, MapInteraction } from '../model/Application';
import Layer, { DefaultLayerSourceConfigWMTS } from '../model/Layer';
import { getBearerTokenHeader } from '../security/getBearerTokenHeader';
import SHOGunAPIClient from '../service/SHOGunAPIClient';

export interface SHOGunApplicationUtilOpts {
  client?: SHOGunAPIClient;
}

class SHOGunApplicationUtil<
  T extends Application,
  S extends Layer
> {

  private readonly client: SHOGunAPIClient | undefined;

  constructor(opts?: SHOGunApplicationUtilOpts) {
    // TODO Default client?
    this.client = opts?.client;
  }

  async parseMapView(application: T, additionalOpts?: OlViewOptions): Promise<OlView> {

    const customProj4Definitions = application.clientConfig?.mapView?.crsDefinitions || [];

    const proj4Definitions = [
      ...customProj4Definitions,
      ...defaultProj4CrsDefinitions
    ];

    ProjectionUtil.initProj4Definitions(_uniqueBy(proj4Definitions, 'crsCode'), false);

    const mapView = application.clientConfig?.mapView;

    const projection = mapView?.projection || 'EPSG:3857';
    const zoom = mapView?.zoom || 0;
    const resolutions = mapView?.resolutions;

    let center;
    if (mapView?.center && mapView.center.length === 2) {
      center = fromLonLat([mapView.center[0], mapView.center[1]], projection);
    }

    let extent;
    if (mapView?.extent && mapView.extent.length === 4) {
      const ll = fromLonLat([mapView.extent[0], mapView.extent[1]], projection);
      const ur = fromLonLat([mapView.extent[2], mapView.extent[3]], projection);
      extent = [
        ll[0],
        ll[1],
        ur[0],
        ur[1]
      ];
    }

    return new OlView({
      projection,
      center,
      zoom,
      extent,
      resolutions,
      ...additionalOpts
    });
  }

  async parseLayerTree(application: T, projection?: OlProjectionLike, keepClientConfig = false) {
    const layers = await this.fetchLayers(application);
    if (layers) {
      return this.parseLayerTreeNodes(application, layers, projection, keepClientConfig);
    }
  }

  async parseLayerTreeNodes(application: T, layers: S[], projection?: OlProjectionLike, keepClientConfig = false) {
    const layerTree = application.layerTree;

    if (layerTree) {
      try {
        this.mergeApplicationLayerConfigs(layers, application);

        if (layerTree.children) {
          const nodes = await this.parseNodes(layerTree.children, layers, projection, keepClientConfig);

          return new OlLayerGroup({
            layers: nodes.reverse()
          });
        }
      } catch (e) {
        Logger.warn('Could not parse the layer tree: ', e);
        return new OlLayerGroup();
      }
    }
    return new OlLayerGroup();
  }

  async parseMapInteractions(application: T): Promise<OlInteraction[] | OlCollection<OlInteraction>> {
    const interactions = application.clientConfig?.mapInteractions;

    if (!interactions) {
      return DefaultInteractions();
    }

    const classMap: Record<MapInteraction, any> = {
      DragRotate: OlDragRotate,
      DragRotateAndZoom: OlDragRotateAndZoom,
      DblClickDragZoom: OlDblClickDragZoom,
      DoubleClickZoom: OlDoubleClickZoom,
      DragPan: OlDragPan,
      PinchRotate: OlPinchRotate,
      PinchZoom: OlPinchZoom,
      KeyboardPan: OlKeyboardPan,
      KeyboardZoom: OlKeyboardZoom,
      MouseWheelZoom: OlMouseWheelZoom,
      DragZoom: OlDragZoom
    };

    return interactions.map((interaction: keyof typeof classMap) => {
      const InteractionClass = classMap[interaction] as typeof OlInteraction;
      if (InteractionClass) {
        return new InteractionClass();
      }
      Logger.warn(`Interaction '${interaction}' not supported.`);
    }).filter((interaction: OlInteraction | undefined) => interaction !== undefined) as OlInteraction[];
  }

  private async fetchLayers(application: T): Promise<S[]|undefined> {
    const layerTree = application.layerTree;

    if (!layerTree) {
      return;
    }

    const layerIds: number[] = this.getLayerIds(layerTree.children);

    if (!this.client) {
      Logger.warn('Cannot fetch the layers in layertree because no ' +
        'SHOGunClient has been provided.');
      return;
    }

    if (layerIds.length === 0) {
      return [];
    }

    try {
      const {
        allLayersByIds: layers
      } = await this.client.graphql().sendQuery<S[]>({
        query: allLayersByIds,
        variables: {
          ids: layerIds
        }
      });

      return layers;
    } catch (e) {
      Logger.warn('Could not parse the layer tree: ', e);
      return [];
    }
  }

  getLayerIds(nodes: DefaultLayerTree[], ids?: number[]) {
    const layerIds: number[] = ids ?? [];

    for (const node of nodes) {
      if (node.children?.length > 0) {
        this.getLayerIds(node.children, layerIds);
      } else {
        if (node.layerId) {
          layerIds.push(node.layerId);
        }
      }
    }

    return layerIds;
  }

  async parseNodes(nodes: DefaultLayerTree[], layers: S[], projection?: OlProjectionLike, keepClientConfig = false) {
    const collection: OlLayerBase[] = [];

    for (const node of nodes) {
      if (node.children?.length > 0) {
        collection.push(await this.parseFolder(node, layers, projection, keepClientConfig));
      } else {
        const layerNode = layers.find(l => l.id === node.layerId);
        if (layerNode) {
          let olLayer;
          try {
            olLayer = await this.parseLayer(layerNode as S, projection);
          } catch (error) {
            Logger.warn('Could not parse layer: ', error);
          }

          if (!olLayer) {
            continue;
          }

          olLayer.setVisible(node.checked);
          if (node.title) {
            olLayer.set('name', node.title);
          }
          if (keepClientConfig) {
            olLayer.set('clientConfig', layerNode.clientConfig);
          }
          collection.push(olLayer);
        }
      }
    }

    return collection;
  }

  async parseFolder(el: DefaultLayerTree, layers: S[], projection?: OlProjectionLike, keepClientConfig = false) {
    const layersInFolder = await this.parseNodes(el.children, layers, projection, keepClientConfig);

    const folder = new OlLayerGroup({
      layers: layersInFolder.reverse()
    });

    folder.set('name', el.title);

    return folder;
  }

  async parseLayer(layer: S, projection?: OlProjectionLike, parseFromCapabilities = true) {
    if (layer.type === 'WMS') {
      return this.parseImageLayer(layer, projection);
    }

    if (layer.type === 'TILEWMS') {
      return this.parseTileLayer(layer, projection);
    }

    if (layer.type === 'WMTS') {
      return await this.parseWMTSLayer(layer, projection, parseFromCapabilities);
    }

    if (layer.type === 'WFS') {
      return this.parseWFSLayer(layer, projection);
    }

    if (layer.type === 'OGC_FEATURES') {
      return this.parseOGCFeaturesLayer(layer, projection);
    }

    if (layer.type === 'WMSTIME') {
      return await this.parseWMSTimeLayer(layer);
    }

    if (layer.type === 'XYZ') {
      return this.parseXYZLayer(layer);
    }

    if (layer.type === 'MVT') {
      return this.parseMvtLayer(layer, projection);
    }

    if (layer.type === 'MAPBOXSTYLE') {
      return await this.parseMapboxStyleLayer(layer, projection);
    }

    Logger.error(`Unsupported layer type ${layer.type} given. Currently only WMS, TILEWMS, WMTS, ` +
             'WFS, WMSTIME, XYZ and MAPBOXSTYLE are supported.');
  }

  parseImageLayer(layer: S, projection: OlProjectionLike = 'EPSG:3857') {
    const {
      attribution,
      url,
      layerNames,
      useBearerToken,
      requestParams = {
        TRANSPARENT: true
      }
    } = layer.sourceConfig || {};

    const {
      minResolution,
      maxResolution,
      crossOrigin,
      opacity
    } = layer.clientConfig || {};

    const loaderOptions: WmsLoaderOptions = {
      url,
      projection: projection,
      params: {
        LAYERS: layerNames,
        ...requestParams
      },
      crossOrigin
    };

    if (useBearerToken) {
      loaderOptions.load = (imageElement, src) => {
        return this.imageLoadFunction(imageElement, src, true);
      };
    }

    const loader = createWmsLoader(loaderOptions);

    const source = new OlSourceImage({
      attributions: attribution,
      loader: loader
    });

    const imageLayer = new OlImageLayer({
      source,
      minResolution,
      maxResolution,
      opacity
    });

    this.setLayerProperties(imageLayer, layer);

    return imageLayer;
  }

  parseTileLayer(layer: S, projection: OlProjectionLike = 'EPSG:3857') {
    const {
      attribution,
      url,
      layerNames,
      useBearerToken,
      tileSize = 256,
      tileOrigin,
      resolutions,
      requestParams = {
        TRANSPARENT: true
      }
    } = layer.sourceConfig || {};

    const {
      minResolution,
      maxResolution,
      crossOrigin,
      opacity
    } = layer.clientConfig || {};

    let tileGrid;
    if (tileSize && resolutions && tileOrigin) {
      if (typeof projection === 'string') {
        const olProjection = getProjObject(projection);

        const customTileGrid = createXYZ({
          extent: olProjection?.getExtent(),
          tileSize
        });
      }

      tileGrid = new OlTileGrid({
        resolutions,
        tileSize: [tileSize, tileSize],
        origin: tileOrigin
      });
    }

    const sourceConfig: OlTileWMSOptions = {
      url,
      tileGrid,
      attributions: attribution,
      projection,
      params: {
        LAYERS: layerNames,
        ...requestParams
      },
      crossOrigin
    };

    if (useBearerToken) {
      sourceConfig.tileLoadFunction = (imageTile: OlTile, src: string) =>
        this.tileImageLoadFunction(imageTile, src, true);
    }

    const source = new OlTileWMS(sourceConfig);

    const tileLayer = new OlTileLayer({
      source,
      minResolution,
      maxResolution,
      opacity
    });

    this.setLayerProperties(tileLayer, layer);

    return tileLayer;
  }

  async parseWMTSLayer(layer: S, projection: OlProjectionLike = 'EPSG:3857', parseFromCapabilities = true) {
    const {
      attribution,
      url,
      layerNames,
      matrixSet,
      wmtsDimensions
    } = layer.sourceConfig || {};

    const {
      minResolution,
      maxResolution,
      crossOrigin,
      opacity
    } = layer.clientConfig || {};

    let wmtsSource: OlSourceWMTS | undefined;

    if (parseFromCapabilities) {
      const wmtsCapabilitiesParser = new OlWMTSCapabilities();

      const capabilitiesUrl = UrlUtil.createValidGetCapabilitiesRequest(url, 'WMTS');

      let capabilities;
      try {
        const capabilitiesResponse = await fetch(capabilitiesUrl);
        const capabilitiesResponseText = await capabilitiesResponse.text();

        capabilities = wmtsCapabilitiesParser.read(capabilitiesResponseText);
      } catch (error) {
        Logger.error(
          `WMTS layer '${layerNames}' could not be created, error while ` +
          `reading the WMTS GetCapabilities: ${error}`
        );
        return;
      }

      let optionsConfig: any = {
        layer: layerNames,
        projection: projection
      };

      if (matrixSet) {
        optionsConfig = {
          matrixSet,
          ...optionsConfig
        };
      }

      const options = optionsFromCapabilities(capabilities, optionsConfig);

      if (!options) {
        Logger.error('Could not get the options from the capabilities');
        return;
      }

      const tileGrid = options.tileGrid;

      if (!tileGrid || !(tileGrid instanceof OlTileGridWMTS)) {
        Logger.error('Cannot build WMTS source without a valid tileGrid instance');
        return;
      }

      // update matrix sizes since these can differ from default set (Math.pow(2, x)),
      // which is usually used with EPSG:3857 based tile grids
      const resolutions: number[] = tileGrid.getResolutions();
      const minZoom = tileGrid.getMinZoom();
      const matrixSizes = new Array(length);
      const origins = new Array(length);
      const tileSizes = new Array(length);
      for (let zoomLevel = minZoom; zoomLevel < resolutions?.length; ++zoomLevel) {
        matrixSizes[zoomLevel] = tileGrid.getFullTileRange(zoomLevel)?.getSize();
        origins[zoomLevel] = tileGrid.getOrigin(zoomLevel);
        tileSizes[zoomLevel] = tileGrid.getTileSize(zoomLevel);
      }

      if (wmtsDimensions) {
        for (const [key, value] of Object.entries(wmtsDimensions)) {
          if (!options?.dimensions?.[key]) {
            Logger.error(`WMTS layer '${layerNames}' has wmtsDimension ${key} configured but the capabilities ` +
              `of the layer only offer dimensions ${Object.keys(options?.dimensions ?? {}).join(', ')}.`);
            return;
          }
          options.dimensions[key] = value;
        }
      }

      wmtsSource = new OlSourceWMTS({
        ...options,
        ...{
          tileGrid: new OlTileGridWMTS({
            resolutions: tileGrid.getResolutions(),
            matrixIds: tileGrid.getMatrixIds(),
            extent: tileGrid.getExtent(),
            sizes: matrixSizes,
            origins,
            tileSizes
          }),
          attributions: attribution,
          crossOrigin
        }
      });

      let legendUrl = '';
      capabilities.Contents?.Layer?.forEach((l: any) => {
        if (l.Identifier === layerNames) {
          l.Style?.forEach((s: any) => {
            if (s.LegendURL) {
              legendUrl = s.LegendURL[0].href;
            }
          });
        }
      });

      wmtsSource.set('matrixSizes', matrixSizes);
      wmtsSource.set('legendUrl', legendUrl);
    } else {
      const wmtsCfg = layer.sourceConfig as unknown as DefaultLayerSourceConfigWMTS;
      const tileGridCfg = wmtsCfg.tileGrid;

      if (!tileGridCfg?.origins || !tileGridCfg.resolutions || !tileGridCfg.matrixIds || !tileGridCfg.matrixSizes) {
        Logger.error(`WMTS layer '${layerNames}' has an incomplete tileGrid configuration.`);
        return;
      }

      if (!wmtsCfg.urls?.length || !wmtsCfg.matrixSet || !wmtsCfg.wmtsLayerName || !wmtsCfg.wmtsStyle) {
        Logger.error(`WMTS layer '${layerNames}' has an incomplete source configuration.`);
        return;
      }

      const wmtsTileGrid = new OlTileGridWMTS({
        origins: tileGridCfg.origins,
        resolutions: tileGridCfg.resolutions,
        matrixIds: tileGridCfg.matrixIds,
        sizes: tileGridCfg.matrixSizes,
        tileSizes: tileGridCfg.tileSizes ?? tileGridCfg.resolutions.map(() => [256, 256])
      });

      wmtsSource = new OlSourceWMTS({
        attributions: attribution,
        crossOrigin,
        dimensions: wmtsDimensions,
        format: wmtsCfg.format || 'image/png',
        layer: wmtsCfg.wmtsLayerName,
        matrixSet: wmtsCfg.matrixSet,
        projection: wmtsCfg.projection ?? projection,
        requestEncoding: wmtsCfg.requestEncoding,
        style: wmtsCfg.wmtsStyle,
        tileGrid: wmtsTileGrid,
        urls: wmtsCfg.urls
      });

      wmtsSource.set('matrixSizes', tileGridCfg.matrixSizes);
      wmtsSource.set('legendUrl', wmtsCfg.legendUrl ?? '');
    }

    if (!wmtsSource || !(wmtsSource instanceof OlSourceWMTS)) {
      Logger.error('Could not create a valid WMTS source');
      return;
    }

    const wmtsLayer = new OlTileLayer({
      source: wmtsSource,
      minResolution,
      maxResolution,
      opacity
    });

    this.setLayerProperties(wmtsLayer, layer);
    return wmtsLayer;
  }

  parseWFSLayer(layer: S, projection: OlProjectionLike = 'EPSG:3857') {
    const {
      attribution,
      url,
      layerNames,
      useBearerToken,
      requestParams = {}
    } = layer.sourceConfig || {};

    const {
      minResolution,
      maxResolution,
      opacity
    } = layer.clientConfig || {};

    const source = new OlSourceVector({
      format: new OlFormatGeoJSON(),
      attributions: attribution,
      strategy: olStrategyBbox,
      loader: (extent, resolution, proj, success, failure) => {
        const params = UrlUtil.objectToRequestString({
          SERVICE: 'WFS',
          VERSION: '2.0.0',
          REQUEST: 'GetFeature',
          TYPENAMES: layerNames,
          // TODO: This can be overriden by requestParams, but the source assumes GeoJSON
          OUTPUTFORMAT: 'application/json',
          SRSNAME: projection,
          BBOX: `${extent.join(',')},${projection}`,
          ...requestParams
        });

        this.bearerTokenLoadFunctionVector(url, params, extent, !!useBearerToken, source, success, failure);
      }
    });

    const vectorLayer = new OlLayerVector({
      source,
      minResolution,
      maxResolution,
      opacity
    });

    this.setLayerProperties(vectorLayer, layer);

    return vectorLayer;
  }

  parseOGCFeaturesLayer(layer: S, projection: OlProjectionLike = 'EPSG:3857') {
    const {
      attribution,
      url,
      useBearerToken,
      requestParams = {}
    } = layer.sourceConfig || {};

    const {
      minResolution,
      maxResolution,
      opacity
    } = layer.clientConfig || {};

    const projNum = getProjObject(projection)?.getCode().split(':')[1];

    const source = new OlSourceVector({
      format: new OlFormatGeoJSON(),
      attributions: attribution,
      strategy: olStrategyBbox,
      loader: (extent, resolution, proj, success, failure) => {
        const params = UrlUtil.objectToRequestString({
          bbox: extent.join(','),
          'bbox-crs': projNum,
          crs: projNum,
          ...requestParams
        });

        this.bearerTokenLoadFunctionVector(url, params, extent, !!useBearerToken, source, success, failure);
      }
    });

    const vectorLayer = new OlLayerVector({
      source,
      minResolution,
      maxResolution,
      opacity
    });

    this.setLayerProperties(vectorLayer, layer);

    return vectorLayer;
  }

  async parseWMSTimeLayer(layer: S , projection: OlProjectionLike = 'EPSG:3857') {
    const timeLayer = this.parseTileLayer(layer, projection);

    const layerBaseUrl = layer.sourceConfig.url;
    const wmsVersion = layer.sourceConfig.requestParams?.VERSION as string || '1.3.0';

    const capabilitiesUrl = UrlUtil.createValidGetCapabilitiesRequest(
      layerBaseUrl, 'WMS', wmsVersion);

    const capabilities = await CapabilitiesUtil.getWmsCapabilities(capabilitiesUrl, {
      headers: layer.sourceConfig.useBearerToken ? {
        ...getBearerTokenHeader(this.client?.getKeycloak())
      } : {}
    });

    const layerCapabilities = capabilities.Capability?.Layer?.Layer?.find((l: any) => {
      const layerNameCandidates: string[] = [
        layer.sourceConfig.layerNames,
        layer.sourceConfig.layerNames.split(':')[1]
      ].filter(name => name !== null);

      return layerNameCandidates.includes(l.Name);
    });

    const dimension = layerCapabilities?.Dimension;

    if (!dimension) {
      return timeLayer;
    }

    let timeDimension;

    if (Array.isArray(dimension)) {
      timeDimension = dimension.find((d: any) => d.name === 'time');
    } else {
      timeDimension = dimension.name === 'time' ? dimension : null;
    }

    if (!timeDimension) {
      return timeLayer;
    }

    let timeRange;
    let timeDefault;
    if (wmsVersion === '1.3.0') {
      timeRange = timeDimension['#text'];
      timeDefault = timeDimension.default;
    } else {
      const extent = layerCapabilities?.Extent;
      let timeDimensionExtent;
      if (Array.isArray(extent)) {
        timeDimensionExtent = extent?.find((d: any) => d.name === 'time');
      } else {
        timeDimensionExtent = extent?.name === 'time' ? extent : null;
      }
      if (!timeDimensionExtent) {
        return timeLayer;
      }
      timeRange = timeDimensionExtent['#text'];
      timeDefault = timeDimensionExtent.default;
    }

    timeLayer.set('dimension', {
      name: timeDimension.name,
      values: timeRange
    });

    if (timeDefault) {
      timeLayer.getSource()?.updateParams({
        TIME: timeDefault
      });
    }

    return timeLayer;
  }

  parseXYZLayer(layer: S) {
    const {
      attribution,
      tileSize = 256,
      url,
      useBearerToken
    } = layer.sourceConfig || {};

    const {
      minResolution,
      maxResolution,
      crossOrigin,
      opacity
    } = layer.clientConfig || {};

    // TODO Apply loader function only if useBearerToken is true?

    const source = new OlSourceImageTile({
      attributions: attribution,
      tileSize,
      crossOrigin: crossOrigin as OlCrossOriginAttribute,
      // TODO This should be configurable -> it is not the projection of the
      // application, but the projection of the layer (the tiles)
      // projection: projection,
      loader: async (z, x, y, opts) => {
        return this.xyzLoaderFunction(url, z, x, y, opts.maxY, opts.crossOrigin, useBearerToken);
      }
    });

    const xyzLayer = new OlTileLayer({
      source,
      minResolution,
      maxResolution,
      opacity
    });

    this.setLayerProperties(xyzLayer, layer);

    return xyzLayer;
  }

  parseMvtLayer(layer: S, projection: OlProjectionLike = 'EPSG:3857') {
    const {
      url,
      useBearerToken
    } = layer.sourceConfig || {};

    const source = new OlSourceVectorTile({
      format: new OlFormatMVT(),
      url,
      projection
    });

    // TODO This seems not be tested yet
    if (!_isNil(useBearerToken)) {
      source.setTileLoadFunction((imageTile: OlTile, src: string) =>
        this.tileImageLoadFunction(imageTile, src, true));
    }

    const mvtLayer = new OlVectorTileLayer({
      source
    });

    this.setLayerProperties(mvtLayer, layer);

    return mvtLayer;
  }

  async parseMapboxStyleLayer(layer: S, projection?: OlProjectionLike) {
    const {
      url,
      useBearerToken,
      resolutions
    } = layer.sourceConfig || {};

    const {
      minResolution,
      maxResolution,
      opacity,
    } = layer.clientConfig || {};

    const mapBoxLayerGroup = new OlLayerGroup({
      minResolution,
      maxResolution,
      opacity
    });

    try {
      await applyMapboxStyle(
        mapBoxLayerGroup,
        url,
        {
          projection: (projection instanceof OlProjection) ? projection.getCode() : projection,
          resolutions: resolutions,
          transformRequest: (resourceUrl) => {
            return new Request(resourceUrl, {
              headers: useBearerToken ? {
                ...getBearerTokenHeader(this.client?.getKeycloak())
              } : {}
            });
          }
        }
      );
    } catch (e) {
      Logger.error(`Could apply mapbox style to OlLayerGroup: ${e}`);
    }

    this.setLayerProperties(mapBoxLayerGroup, layer);

    return mapBoxLayerGroup;
  }

  getMapScales(resolutions: number[], projUnit: Units = 'm'): number[] {
    return resolutions
      .map((res: number) =>
        MapUtil.roundScale(MapUtil.getScaleForResolution(res, projUnit) as number
        ))
      .reverse();
  }

  private mergeApplicationLayerConfigs(layers: S[], application: T): void {
    application.layerConfig?.forEach(layerConfig => {
      const layerCandidate = layers.find(layer => layer.id === layerConfig.layerId);

      if (!layerCandidate) {
        return;
      }

      layerCandidate.clientConfig = {
        ...layerCandidate.clientConfig,
        ...layerConfig.clientConfig
      };

      layerCandidate.sourceConfig = {
        ...layerCandidate.sourceConfig,
        ...layerConfig.sourceConfig
      };
    });
  }

  private setLayerProperties(olLayer: OlLayerBase, layer: S): void {
    olLayer.set('shogunId', layer.id);
    olLayer.set('name', layer.name);
    olLayer.set('type', layer.type);
    olLayer.set('searchable', layer.clientConfig?.searchable);
    olLayer.set('propertyConfig', layer.clientConfig?.propertyConfig);
    olLayer.set('downloadConfig', layer.clientConfig?.downloadConfig);
    olLayer.set('searchConfig', layer.clientConfig?.searchConfig);
    olLayer.set('legendUrl', layer.sourceConfig?.legendUrl);
    olLayer.set('hoverable', layer.clientConfig?.hoverable);
    olLayer.set('useBearerToken', layer.sourceConfig?.useBearerToken);
    olLayer.set('editable', layer.clientConfig?.editable);
    olLayer.set('editFormConfig', layer.clientConfig?.editFormConfig);
    olLayer.set('featureInfoFormConfig', layer.clientConfig?.featureInfoFormConfig);
    olLayer.set('styleUrl', layer.clientConfig?.styleUrl);
  }

  private async bearerTokenLoadFunctionVector(
    url: string,
    params: string,
    extent: OlExtent,
    useBearerToken: boolean,
    source: OlSourceVector,
    success?: (features: OlFeature<OlGeometry>[]) => void,
    failure?: () => void
  ) {
    try {
      const urlWithParams = `${url}${url.endsWith('?') ? '' : '?'}${params}`;

      const response = await fetch(urlWithParams, {
        headers: useBearerToken ? {
          ...getBearerTokenHeader(this.client?.getKeycloak())
        } : {}
      });

      if (!response.ok) {
        throw new Error('No successful response');
      }

      const features = source.getFormat()?.readFeatures(await response.json());
      if (features) {
        source.addFeatures(features as OlFeature<OlGeometry>[]);
      }

      success?.(features as OlFeature<OlGeometry>[]);
    } catch (error) {
      source.removeLoadedExtent(extent);
      failure?.();
      Logger.error('Error loading features: ', error);
    }
  }

  private async tileImageLoadFunction(imageTile: OlTile, src: string, useBearerToken = false) {
    try {
      // TODO Check for mvt layers
      if (!(imageTile instanceof OlImageTile)) {
        throw new Error('ImageTile expected');
      }

      // if (imageTile instanceof OlVectorTile) {
      //   imageTile.getI
      // }

      const imageElement = imageTile.getImage();

      if (!(imageElement instanceof HTMLImageElement)) {
        throw new Error('HTMLImageElement expected');
      }

      const blob = await this.getImgBlob(src, useBearerToken);

      const objectUrl = URL.createObjectURL(blob);
      imageElement.src = objectUrl;

      imageElement.onload = () => {
        URL.revokeObjectURL(objectUrl);
      };
    } catch (error) {
      Logger.error('Error while loading an image tile: ', error);

      imageTile.setState(OlTileState.ERROR);
    }
  }

  private async imageLoadFunction(imageElement: HTMLImageElement, src: string, useBearerToken = false) {
    try {
      const blob = await this.getImgBlob(src, useBearerToken);

      const objectUrl = URL.createObjectURL(blob);
      imageElement.src = objectUrl;

      imageElement.onload = () => {
        URL.revokeObjectURL(objectUrl);
      };

      await imageElement.decode();

      return imageElement;
    } catch (error) {
      if (imageElement.complete && imageElement.width) {
        return imageElement;
      }

      throw new Error('Error while loading image: ' + error);
    }
  }

  private async xyzLoaderFunction(url: string, z: number, x: number, y: number,
    maxY?: number, crossOrigin?: string, useBearerToken = false) {
    try {
      const imageElement = new Image();

      imageElement.crossOrigin = crossOrigin ?? null;

      const src = renderXYZTemplate(url, z, x, y, maxY);

      return await this.imageLoadFunction(imageElement, src, useBearerToken);
    } catch (error) {
      throw new Error('Error while loading XYZ image tile: ' + error);
    }
  }

  private async getImgBlob(src: string, useBearerToken = false) {
    const response = await fetch(src, {
      headers: useBearerToken ? {
        ...getBearerTokenHeader(this.client?.getKeycloak())
      } : {}
    });

    if (!response.ok) {
      throw new Error(`No successful response: ${response.status}`);
    }

    const blob = await response.blob();

    if (!/image\/*/.test(blob.type)) {
      throw new Error(`Unexpected format ${blob.type} returned`);
    }

    return blob;
  };
}

export default SHOGunApplicationUtil;
