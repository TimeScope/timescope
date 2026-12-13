import {
  BoundingSphere,
  ComponentDatatype,
  Geometry,
  GeometryAttribute,
  GeometryAttributes,
  PrimitiveType,
} from "cesium";

/** Cesium's longitude splitter copies position/applyOffset for LINES, not normals. */
export function flatLineGeometry(values: Float64Array) {
  return new Geometry({
    attributes: Object.assign(new GeometryAttributes(), {
      position: new GeometryAttribute({
        componentDatatype: ComponentDatatype.DOUBLE,
        componentsPerAttribute: 3,
        values,
      }),
    }),
    primitiveType: PrimitiveType.LINES,
    boundingSphere: BoundingSphere.fromVertices(values),
  });
}
